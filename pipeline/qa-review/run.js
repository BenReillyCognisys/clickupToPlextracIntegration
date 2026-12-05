// One automated QA run over a Plextrac report.
//
//   1. Read the report, the client and every finding in full.
//   2. Deterministic checks: empty custom fields, %%VARIABLES%% nothing can fill.
//   3. Claude reads the report as the client will (./review) and proposes edits, flags
//      and Executive Summary suggestions. Second round: only the fields changed since
//      the last QA run are sent (plus the Executive Summary and Issue Matrix, whose
//      counts depend on the findings), and edits a person has reverted or overwritten
//      are never proposed again.
//   4. Every edit goes through the code guards (./guards), then an independent Claude
//      check (verifyEdits). Anything either rejects is recorded and not made.
//   5. mode 'apply': back the whole report up (.ptrac + JSON) to Drive, then write the
//      edits (./apply), each field only if nobody has changed it in the meantime. No
//      backup, no edits: the run carries on report-only and says why.
//   6. Record the run, every edit (before/after, for reverts), flags and suggestions,
//      and the real cost (lib/qa-run-store), and return it for Slack.
//
// The run's spend is capped (QA_COST_CAP_GBP, default £1.50). Reaching the cap stops
// the run: nothing unverified is written.

const api = require('../../lib/plextrac-api');
const log = require('../../lib/logger');
const { CostMeter, OverBudgetError } = require('../../lib/ai-client');
const { findingCounts, countMismatches, htmlToText, describeCounts } = require('../../lib/issue-counts');
const { variableValues, unfilledVariables } = require('../../lib/plextrac-variables');
const { defaultStore } = require('../../lib/qa-run-store');
const fields = require('./report-fields');
const T = require('./targets');
const { checkEdit } = require('./guards');
const review = require('./review');
const { writeTargets } = require('./apply');
const { backupBeforeEdit } = require('./backup');
const { limiter } = require('../../lib/concurrency');

const PLEXTRAC_BASE = `https://${process.env.PLEXTRAC_INSTANCE || 'cognisys.plextrac.com'}`;
const reportUrlOf = (c, r) => `${PLEXTRAC_BASE}/client/${c}/report/${r}`;
const ALWAYS_SECOND_ROUND = ['executive summary', 'issue matrix'];

const rows = (r) => (Array.isArray(r) ? r : (Array.isArray(r?.data) ? r.data : []));
const listedId = (row) => (Array.isArray(row?.data) ? row.data[0] : (row?.flaw_id ?? row?.id));

async function loadReport({ clientId, reportId, plextrac }) {
  const [report, clientRecord, listed] = await Promise.all([
    plextrac.getReport(clientId, reportId),
    plextrac.getClient(clientId).catch(() => null),
    plextrac.listReportFindings(clientId, reportId),
  ]);
  if (!report || typeof report !== 'object') throw new Error(`Plextrac returned no report ${reportId}`);
  const slots = limiter(4);
  const findings = await Promise.all(rows(listed).map((row) => slots(() => plextrac.getFinding(clientId, reportId, listedId(row)))));
  return { report, clientRecord, findings: findings.filter(Boolean) };
}

// Technical details and references: context the review may flag, never edit.
function readonlyContext(findings, only) {
  const out = [];
  for (const f of findings) {
    const id = String(f.flaw_id ?? f.id);
    if (only && !only.has(id)) continue;
    const details = Object.values(f.fields || {}).map((x) => (x && typeof x === 'object' ? `${x.label || ''}: ${x.value || ''}` : '')).join('\n');
    const text = [details, f.references ? `References: ${f.references}` : ''].filter((s) => s.trim()).join('\n');
    if (text.trim()) out.push({ label: `${f.title} — technical details & references`, text: T.tokeniseImages(text).text, findingId: id });
  }
  return out;
}

// Edits a person reverted, or overwrote (QA's text is no longer in the field).
function suppressedEdits(previous, targetsByKey) {
  const out = [];
  for (const e of previous) {
    if (e.status === 'reverted') out.push(e);
    else if (e.status === 'applied') {
      const t = targetsByKey.get(e.target_key);
      if (t && !t.text.includes(e.after)) out.push(e);
    }
  }
  return out.map((e) => ({ target_key: e.target_key, label: e.target?.label, before: e.before, after: e.after }));
}

const sameChange = (a, s) => {
  const n = (x) => String(x ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  return n(a.before) === n(s.before) && n(a.after) === n(s.after);
};

function targetView(t) {
  return { kind: t.kind, label: t.label, field: t.field, finding_id: t.findingId ?? null, finding_title: t.findingTitle ?? null };
}

/**
 * @param {object} args
 * @param {number|string} args.clientId
 * @param {number|string} args.reportId
 * @param {'first'|'second'|'adhoc'} args.round
 * @param {'apply'|'check'} args.mode
 * @param {{name?, email?}|null} [args.requestedBy]
 * @param {object} [args.store]      lib/qa-run-store (memory backend for dry runs)
 * @param {object} [args.plextrac]   api override
 * @param {Function} [args.backup]   backup override
 * @param {Function} [args.onStarted]  (run) => void, once the run record exists
 */
async function runQa({
  clientId, reportId, round = 'first', mode = 'apply', requestedBy = null,
  store = defaultStore(), plextrac = api, backup = backupBeforeEdit, onStarted,
}) {
  const meter = new CostMeter();
  const loaded = await loadReport({ clientId, reportId, plextrac });
  const { report, clientRecord, findings } = loaded;
  const clientName = fields.clientNameFromRecord(clientRecord, report.client_name || `Client ${clientId}`);

  const run = await store.createRun({
    report_id: String(reportId), client_id: String(clientId), client_name: clientName, report_name: report.name,
    round, mode, requested_by: requestedBy, report_url: reportUrlOf(clientId, reportId), cost: meter.summary(),
    counts: { applied: 0, rejected: 0, reverted: 0, flags: 0, suggestions: 0 },
  });
  if (onStarted) await onStarted(run);
  log.info('QA run started', { run_id: run.run_id, report_id: reportId, round, mode });

  const result = {
    run, clientName, report, edits: [], flags: [], suggestions: [], notes: [], emptyFields: [], backup: null,
    counts: findingCounts(findings),
  };

  try {
    // ── 1. Targets ───────────────────────────────────────────────────────────
    const all = T.readTargets(report, findings);
    const byKey = new Map(all.map((t) => [t.key, t]));
    let targets = all;
    let previousEdits = [];
    let readonlyOnly = null;
    if (round === 'second') {
      const last = await store.lastRunFor(reportId);
      previousEdits = await store.editsForReport(reportId);
      if (last?.field_hashes) {
        targets = all.filter((t) => last.field_hashes[t.key] !== T.hash(t.raw)
          || ALWAYS_SECOND_ROUND.includes(T.norm(t.label)));
        readonlyOnly = new Set(targets.filter((t) => t.findingId != null).map((t) => String(t.findingId)));
        result.notes.push(`Second round: ${targets.length} of ${all.length} fields changed since the last QA run (or carry the issue counts) and were re-checked.`);
      }
    } else {
      previousEdits = await store.editsForReport(reportId);
    }
    targets.forEach((t, i) => { t.id = `T${i + 1}`; });
    const readonly = readonlyContext(findings, readonlyOnly).map((r, i) => ({ ...r, id: `R${i + 1}` }));
    const suppressed = suppressedEdits(previousEdits, byKey);

    // ── 2. Deterministic checks ──────────────────────────────────────────────
    result.emptyFields = fields.findEmptyCustomFields(report);
    const vars = variableValues({ report, clientName });
    for (const t of all) {
      for (const v of unfilledVariables(t.raw, vars)) {
        result.flags.push({ target_label: t.label, category: 'template_remnant', quote: v, issue: `${v} has no value to fill it with; fill in the matching custom field or replace it with text.` });
      }
    }

    // ── 3. Review ────────────────────────────────────────────────────────────
    const facts = review.buildFacts({ report, clientName, customFields: fields.getReportCustomFields(report), findings, counts: result.counts });
    const byId = new Map(targets.map((t) => [t.id, t]));
    // A flag may cite several fields ("R6, R2"): each id becomes its field's name.
    const oneLabel = (id) => byId.get(id)?.label || readonly.find((r) => r.id === id)?.label || null;
    const labelOf = (id) => oneLabel(id)
      || [...new Set(String(id ?? '').split(/[\s,;/&]+|\band\b/).map((x) => oneLabel(x.trim())).filter(Boolean))].join('; ');
    let proposed = { edits: [], flags: [], suggestions: [] };
    if (targets.length) {
      proposed = await review.reviewReport({ meter, facts, targets, readonly, suppressed });
    }
    for (const f of proposed.flags) result.flags.push({ target_label: labelOf(f.target), category: f.category, quote: f.quote, issue: f.issue });
    for (const s of proposed.suggestions) result.suggestions.push({ target_label: labelOf(s.target), before: s.before, after: s.after, reason: s.reason });

    // ── 4. Guards, then the independent check ───────────────────────────────
    const working = new Map(); // target key → current tokenised text
    const candidates = [];
    for (const [i, e] of proposed.edits.entries()) {
      const t = byId.get(e.target);
      const base = { edit_id: store.newId('qaedit'), run_id: run.run_id, report_id: String(reportId), client_id: String(clientId), target_key: t?.key, target: t ? targetView(t) : { label: e.target }, category: e.category, reason: e.reason, before: e.before, after: e.after };
      if (!t) { result.edits.push({ ...base, status: 'rejected', rejected_reason: 'it names a field that does not exist' }); continue; }
      if (suppressed.some((s) => s.target_key === t.key && sameChange(e, s))) {
        result.edits.push({ ...base, status: 'rejected', rejected_reason: 'a person reverted or rewrote this change before' });
        continue;
      }
      const text = working.get(t.key) ?? t.text;
      const check = checkEdit({ target: t, text, edit: e });
      if (!check.ok) { result.edits.push({ ...base, status: 'rejected', rejected_reason: check.reason }); continue; }
      working.set(t.key, check.text);
      candidates.push({ id: String(i), base: { ...base, replace_all: check.replaceAll }, target: t, edit: e, text });
    }

    let verdicts = new Map();
    try {
      verdicts = await review.verifyEdits({ meter, facts, items: candidates.map(({ id, target, edit, text }) => ({ id, target, edit, text })) });
    } catch (err) {
      if (err instanceof OverBudgetError) throw err;
      log.error('QA edit check failed — no edits will be made', { run_id: run.run_id, reason: err.message });
      result.notes.push(`The independent check of the edits failed (${err.message}), so no edits were made.`);
    }

    // Re-apply only the approved edits, in order, per field.
    const finalText = new Map();
    const approved = [];
    for (const c of candidates) {
      const v = verdicts.get(c.id);
      if (!v || v.verdict !== 'ok') {
        result.edits.push({ ...c.base, status: 'rejected', rejected_reason: v ? `independent check: ${v.reason}` : 'not confirmed by the independent check' });
        continue;
      }
      const text = finalText.get(c.target.key) ?? c.target.text;
      const again = checkEdit({ target: c.target, text, edit: c.edit });
      if (!again.ok) { result.edits.push({ ...c.base, status: 'rejected', rejected_reason: again.reason }); continue; }
      finalText.set(c.target.key, again.text);
      approved.push({ ...c, base: { ...c.base, replace_all: again.replaceAll, verified: v.reason } });
    }

    // Counts that still disagree after the edits are a person's job.
    for (const t of all.filter((x) => x.kind === 'narrative')) {
      const text = htmlToText(T.restoreImages(finalText.get(t.key) ?? t.text, t.images));
      for (const m of countMismatches(text, result.counts).filter((x) => x.strong)) {
        result.flags.push({ target_label: t.label, category: 'count', quote: m.quote, issue: `States ${m.stated}${m.severity ? ` ${m.severity}` : ''} but the report has ${m.actual} (${describeCounts(result.counts)}).` });
      }
    }

    // ── 5. Backup and write ─────────────────────────────────────────────────
    const touched = [...finalText.keys()].map((k) => byKey.get(k));
    let writeMode = mode;
    if (mode === 'apply' && approved.length) {
      result.backup = await backup({
        clientId, clientName, reportId, reportName: report.name, round, snapshot: { report, findings, taken_at: new Date() },
      });
      if (!result.backup.ok) {
        writeMode = 'check';
        result.notes.push(`No edits were made: the backup could not be taken (${result.backup.error}).`);
        log.error('QA backup failed — edits not made', { run_id: run.run_id, reason: result.backup.error });
      }
    }

    if (writeMode === 'apply' && approved.length) {
      const writes = touched.map((t) => ({ target: t, expected: t.raw, next: T.restoreImages(finalText.get(t.key), t.images) }));
      const outcome = await writeTargets({ clientId, reportId, writes, plextrac });
      for (const w of writes) {
        const o = outcome.get(w.target.key) || { status: 'error', error: 'not written' };
        const editsHere = approved.filter((a) => a.target.key === w.target.key);
        if (o.status === 'written') {
          await store.addField({ run_id: run.run_id, report_id: String(reportId), target_key: w.target.key, target: targetView(w.target), original: w.target.raw, expected: o.stored ?? w.next });
          for (const a of editsHere) result.edits.push({ ...a.base, status: 'applied' });
        } else {
          const why = o.status === 'conflict' ? 'someone changed this field while QA was running' : (o.error || o.status);
          for (const a of editsHere) result.edits.push({ ...a.base, status: 'skipped', rejected_reason: why });
          if (o.status === 'skipped') result.flags.push({ target_label: w.target.label, category: 'other', quote: '', issue: `QA edits not saved: ${why}.` });
        }
      }
    } else {
      for (const a of approved) result.edits.push({ ...a.base, status: mode === 'check' ? 'proposed' : 'skipped', rejected_reason: mode === 'check' ? null : 'no backup, so not applied' });
    }

    // Field hashes as they now stand in Plextrac, for the next round.
    const hashes = {};
    for (const t of all) {
      const written = finalText.has(t.key) && writeMode === 'apply' && result.edits.some((e) => e.target_key === t.key && e.status === 'applied');
      hashes[t.key] = T.hash(written ? T.restoreImages(finalText.get(t.key), t.images) : t.raw);
    }
    run.field_hashes = hashes;
    run.status = 'done';
  } catch (err) {
    run.status = err instanceof OverBudgetError ? 'over_budget' : 'failed';
    run.error = err.message;
    result.notes.push(err instanceof OverBudgetError
      ? `Stopped at the cost cap (${err.message}); no unverified edits were made.`
      : `QA run failed: ${err.message}`);
    log.error('QA run did not finish', { run_id: run.run_id, report_id: reportId, status: run.status, reason: err.message });
  }

  // ── 6. Record ───────────────────────────────────────────────────────────────
  run.cost = meter.summary();
  run.finished_at = new Date();
  run.counts = {
    applied: result.edits.filter((e) => e.status === 'applied').length,
    proposed: result.edits.filter((e) => e.status === 'proposed').length,
    rejected: result.edits.filter((e) => e.status === 'rejected').length,
    skipped: result.edits.filter((e) => e.status === 'skipped').length,
    reverted: 0,
    flags: result.flags.length,
    suggestions: result.suggestions.length,
    empty_fields: result.emptyFields.length,
  };
  run.backup = result.backup ? { ok: result.backup.ok, url: result.backup.url || null, error: result.backup.error || null } : null;
  run.notes = result.notes;
  try {
    await store.addEdits(result.edits);
    await store.addFlags([
      ...result.flags.map((f) => ({ run_id: run.run_id, report_id: String(reportId), kind: 'flag', ...f })),
      ...result.suggestions.map((s) => ({ run_id: run.run_id, report_id: String(reportId), kind: 'suggestion', ...s })),
    ]);
    const { run_id, ...rest } = run;
    await store.updateRun(run_id, rest);
  } catch (err) {
    log.error('Could not record the QA run', { run_id: run.run_id, reason: err.message });
  }
  log.info('QA run finished', {
    run_id: run.run_id, report_id: reportId, status: run.status, ...run.counts, cost_gbp: run.cost.gbp.toFixed(3),
  });
  return result;
}

module.exports = { runQa, loadReport, suppressedEdits, reportUrlOf };
