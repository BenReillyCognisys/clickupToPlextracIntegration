/**
 * SFE-portal → break.services: the AI QA's runs and edits (the portal's "QA Edits"
 * page). The portal is only the screen; the runs, edits and reverts are here
 * (pipeline/qa-review, lib/qa-run-store).
 *
 * Server-to-server: X-API-Key = BREAK_SERVICES_API_KEY. The portal sends the signed-in
 * user as `actor` ({ email, name }), which is recorded on every revert and run.
 *
 *   GET  /api/qa-edits/runs?limit&q&reportId   recent runs, newest first; q filters by
 *                                              client or report name, or report id
 *   GET  /api/qa-edits/runs/:runId             { run, edits, flags, suggestions }
 *   POST /api/qa-edits/edits/:editId/revert    { force, actor } → 200 { ok, status:
 *                                              'reverted' } | 409 { ok: false, status:
 *                                              'conflict', conflict: { before_qa,
 *                                              after_qa, current } }
 *   POST /api/qa-edits/runs/:runId/revert-all  { force, actor } → { ok, reverted, conflicts }
 *   POST /api/qa-edits/run                     { reportUrl, mode: 'apply'|'check', actor }
 *                                              → 202 { ok, run_id } once the run has
 *                                              started; its results are posted in Slack
 *                                              (SLACK_ADHOC_QA_CHANNEL, else first-round QA)
 */

const express = require('express');
const crypto = require('crypto');
const log = require('../lib/logger');
const slack = require('../lib/slack');
const { defaultStore } = require('../lib/qa-run-store');
const { parseReportLink } = require('../lib/slack-actor');
const revert = require('../pipeline/qa-review/revert');

const router = express.Router();

function timingSafeMatch(a, b) {
  const ab = Buffer.from(String(a ?? ''));
  const bb = Buffer.from(String(b ?? ''));
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

router.use((req, res, next) => {
  const expected = process.env.BREAK_SERVICES_API_KEY;
  const key = req.headers['x-api-key'];
  if (!expected || !key || !timingSafeMatch(key, expected)) {
    return res.status(401).json({ ok: false, error: 'Unauthorized: invalid or missing X-API-Key' });
  }
  return next();
});

// The store is looked up per request so tests can swap it (router.store).
const store = () => router.store || defaultStore();

function actorOf(body) {
  const a = body?.actor;
  if (!a || typeof a !== 'object' || !a.email) return null;
  return { name: String(a.name || a.email).slice(0, 120), email: String(a.email).slice(0, 200), via: 'sfe' };
}

const runView = (r) => ({
  run_id: r.run_id, report_id: r.report_id, client_id: r.client_id, client_name: r.client_name, report_name: r.report_name,
  round: r.round, mode: r.mode, status: r.status, started_at: r.started_at, finished_at: r.finished_at || null,
  requested_by: r.requested_by || null, cost: r.cost || null,
  counts: { applied: 0, rejected: 0, reverted: 0, flags: 0, suggestions: 0, ...(r.counts || {}) },
  backup: r.backup ? { url: r.backup.url || null, ok: Boolean(r.backup.ok) } : null,
  report_url: r.report_url || null, slack_url: r.slack?.url || null, error: r.error || null,
});

const editView = (e) => ({
  edit_id: e.edit_id, target: e.target, category: e.category, reason: e.reason, before: e.before, after: e.after,
  status: e.status, rejected_reason: e.rejected_reason || null, reverted_by: e.reverted_by || null, reverted_at: e.reverted_at || null,
});

router.get('/runs', async (req, res) => {
  try {
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
    const q = String(req.query.q || '').trim().toLowerCase();
    const reportId = req.query.reportId ? String(req.query.reportId) : null;
    let runs = await store().listRuns({ reportId, limit: q ? 500 : limit });
    if (q) {
      runs = runs.filter((r) => [r.client_name, r.report_name, r.report_id].some((v) => String(v ?? '').toLowerCase().includes(q)));
    }
    res.json({ runs: runs.slice(0, limit).map(runView) });
  } catch (err) {
    log.error('QA edits API: listing runs failed', { reason: err.message });
    res.status(502).json({ ok: false, error: err.message });
  }
});

router.get('/runs/:runId', async (req, res) => {
  try {
    const run = await store().getRun(req.params.runId);
    if (!run) return res.status(404).json({ ok: false, error: 'No such QA run' });
    const [edits, flagged] = await Promise.all([store().editsForRun(run.run_id), store().flagsForRun(run.run_id)]);
    return res.json({
      run: runView(run),
      edits: edits.map(editView),
      flags: flagged.filter((f) => f.kind === 'flag').map((f) => ({ target_label: f.target_label, quote: f.quote, issue: f.issue, category: f.category })),
      suggestions: flagged.filter((f) => f.kind === 'suggestion').map((s) => ({ target_label: s.target_label, before: s.before, after: s.after, reason: s.reason })),
    });
  } catch (err) {
    log.error('QA edits API: reading a run failed', { reason: err.message });
    return res.status(502).json({ ok: false, error: err.message });
  }
});

router.post('/edits/:editId/revert', async (req, res) => {
  const actor = actorOf(req.body);
  if (!actor) return res.status(400).json({ ok: false, error: 'actor { email, name } is required' });
  try {
    const r = await revert.revertEdit(req.params.editId, { force: req.body.force === true, actor, store: store() });
    log.info('QA edit revert from SFE', { edit_id: req.params.editId, status: r.status, by: actor.email, force: req.body.force === true });
    if (r.status === 'conflict') return res.status(409).json(r);
    if (!r.ok) return res.status(r.error === 'no such edit' ? 404 : 422).json(r);
    await announce(req.params.editId, actor, req.body.force === true);
    return res.json({ ok: true, status: 'reverted' });
  } catch (err) {
    log.error('QA edits API: revert failed', { edit_id: req.params.editId, reason: err.message });
    return res.status(502).json({ ok: false, status: 'error', error: err.message });
  }
});

router.post('/runs/:runId/revert-all', async (req, res) => {
  const actor = actorOf(req.body);
  if (!actor) return res.status(400).json({ ok: false, error: 'actor { email, name } is required' });
  try {
    const r = await revert.revertRun(req.params.runId, { force: req.body.force === true, actor, store: store() });
    log.info('QA run revert-all from SFE', { run_id: req.params.runId, reverted: r.reverted, conflicts: r.conflicts?.length || 0, by: actor.email });
    if (r.reverted) {
      const run = await store().getRun(req.params.runId);
      if (run?.slack?.channel && run.slack.ts) {
        await slack.postReply(run.slack.channel, run.slack.ts,
          `:leftwards_arrow_with_hook: ${actor.name} reverted all QA edits of this run from SFE${req.body.force === true ? ' (forced)' : ''}: ${r.reverted} field(s) put back.`).catch(() => {});
      }
    }
    return res.json({ ok: r.ok !== false, reverted: r.reverted || 0, conflicts: r.conflicts || [], errors: r.errors || [] });
  } catch (err) {
    log.error('QA edits API: revert-all failed', { run_id: req.params.runId, reason: err.message });
    return res.status(502).json({ ok: false, error: err.message });
  }
});

// A revert made from SFE is posted in the run's Slack thread, as a Slack revert is.
async function announce(editId, actor, force) {
  try {
    const edit = await store().getEdit(editId);
    const run = edit && await store().getRun(edit.run_id);
    if (!run?.slack?.channel || !run.slack.ts) return;
    await slack.postReply(run.slack.channel, run.slack.ts,
      `:leftwards_arrow_with_hook: ${actor.name} reverted the QA edit in *${edit.target?.label || 'a field'}* from SFE${force ? ' (forced, over a later change)' : ''}.`);
  } catch (err) {
    log.warn('Could not post an SFE revert in Slack', { reason: err.message });
  }
}

router.post('/run', async (req, res) => {
  const actor = actorOf(req.body);
  if (!actor) return res.status(400).json({ ok: false, error: 'actor { email, name } is required' });
  const link = parseReportLink(req.body?.reportUrl);
  if (!link) return res.status(400).json({ ok: false, error: 'reportUrl must be a Plextrac report link (…/client/<id>/report/<id>)' });
  const mode = req.body?.mode === 'check' ? 'check' : 'apply';

  // Required here: qa-review loads modules that load the Slack routes.
  const { runQaIntoThread, FIRST_ROUND_QA_CHANNEL } = require('../pipeline/qa-review');
  const channel = process.env.SLACK_ADHOC_QA_CHANNEL || FIRST_ROUND_QA_CHANNEL;
  let threadTs = null;
  try {
    threadTs = await slack.postMessage(channel,
      `:mag: AI QA${mode === 'check' ? ' (check only)' : ''} requested by ${actor.name} from SFE on <https://${process.env.PLEXTRAC_INSTANCE || 'cognisys.plextrac.com'}/client/${link.clientId}/report/${link.reportId}|report ${link.reportId}> — results in the thread.`);
  } catch (err) {
    log.warn('Could not announce an SFE QA run in Slack', { reason: err.message });
  }

  const started = new Promise((resolve) => {
    runQaIntoThread({
      ...link, channel, threadTs, round: 'adhoc', mode, requestedBy: actor, store: store(),
      onStarted: (run) => resolve(run),
    }).then((result) => resolve(result?.run || null), () => resolve(null));
  });
  const timeout = new Promise((resolve) => setTimeout(() => resolve('timeout'), 40000));
  const run = await Promise.race([started, timeout]);
  log.info('QA run started from SFE', { report_id: link.reportId, mode, by: actor.email, run_id: run?.run_id || null });
  if (run === 'timeout') return res.status(202).json({ ok: true, run_id: null, note: 'Started; it will appear in the list shortly.' });
  if (!run) return res.status(502).json({ ok: false, error: 'The QA run could not start — see the Slack thread for why.' });
  return res.status(202).json({ ok: true, run_id: run.run_id });
});

module.exports = router;
