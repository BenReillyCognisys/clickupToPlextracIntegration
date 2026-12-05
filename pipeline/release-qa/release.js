// What happens to each client document once the release check (./index) has read it,
// and the actions on a held document from the Slack thread.
//
//   passed   filed as before: Drive (the release folder) and the report's Artifacts tab
//   held     NOT on Plextrac, so the client can't see it. Filed in Drive under
//            "<release folder>/Held - not sent to the client/" so the PM can open it,
//            and recorded in release_holds. The release thread gets the reasons and:
//              Re-check & publish   re-render the held documents, check again, publish
//                                   what passes (after someone fixed it in Plextrac)
//              Publish anyway       Ben, Punit, Alice only: the held PDF as it is
//              Approve clean-result letter  same three: a letter for a report with no
//                                   findings, with the "did not identify" wording
//              Apply fix            a correction the check found in the report's own text:
//                                   .ptrac backup → edit in Plextrac (revertable like any
//                                   QA edit) → re-render all three → check → publish, and
//                                   remove the superseded artifacts; Drive keeps both
//
// Nothing here is ever thrown at the webhook: failures are logged and posted.

const api = require('../../lib/plextrac-api');
const drive = require('../../lib/google-drive');
const slack = require('../../lib/slack');
const log = require('../../lib/logger');
const clientDocuments = require('../client-documents');
const reportExport = require('../report-export');
const DOCUMENTS = require('../../config/client-documents');
const releaseQa = require('./index');
const T = require('../qa-review/targets');
const { writeTargets } = require('../qa-review/apply');
const { backupBeforeEdit } = require('../qa-review/backup');
const { defaultStore } = require('../../lib/qa-run-store');
const { formatGbp } = require('../../lib/ai-client');
const { withTaskLock } = require('../../lib/task-lock');

const HELD_FOLDER = 'Held - not sent to the client';
const ACTIONS = {
  recheck: 'rel_recheck',
  publishAnyway: 'rel_publish_anyway',
  approveClean: 'rel_approve_clean',
  applyFix: 'rel_apply_fix',
};
const enabled = () => process.env.RELEASE_QA !== 'false';
const fallbackChannel = () => process.env.SLACK_RELEASE_QA_CHANNEL || null;

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const clip = (s, n) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));

// ── Filing ────────────────────────────────────────────────────────────────────

async function fileHeldCopy({ document, folderId }) {
  if (!folderId) return null;
  try {
    return await drive.uploadFile({
      buffer: document.buffer, filename: `HELD - ${document.filename}`, mimeType: 'application/pdf',
      folderId, subfolder: HELD_FOLDER, overwrite: false,
    });
  } catch (err) {
    log.error('Release check: the held copy could not be filed in Drive', { document: document.doc.key, reason: err.message });
    return null;
  }
}

/**
 * Checks the made documents, publishes what passes and holds the rest.
 *
 * @returns {Promise<{published: string[], held: string[], problems: string[], hold: object|null}>}
 */
async function fileCheckedRelease({
  job, documents, folderId, reason, channel, threadTs, store = defaultStore(), previous = null,
}) {
  const problems = [];
  const published = [];
  const held = [];
  let check;
  try {
    check = await releaseQa.checkRelease({
      clientId: job.clientId, reportId: job.reportId, documents, approvedCleanResult: Boolean(previous?.approved_clean_result),
    });
  } catch (err) {
    log.error('Release check could not run — every document held', { report_id: job.reportId, reason: err.message });
    check = {
      verdicts: new Map(documents.map((d) => [d.doc.key, {
        pass: false, blockers: [{ code: 'check_failed', message: `The release check could not run: ${err.message}` }], warnings: [], fixes: [],
      }])),
      cost: null, notes: [],
    };
  }

  const entries = [];
  for (const document of documents) {
    const v = check.verdicts.get(document.doc.key);
    const entry = {
      key: document.doc.key, name: document.doc.name, filename: document.filename,
      blockers: v.blockers, warnings: v.warnings, fixes: v.fixes, clean_result: Boolean(v.cleanResult),
    };
    if (v.pass) {
      const out = await clientDocuments.publishClientDocument({ document, folderId, clientId: job.clientId, reportId: job.reportId, reason });
      entry.status = out.artifactId ? 'published' : 'publish_failed';
      entry.drive_file = out.driveFile ? { id: out.driveFile.fileId, url: out.driveFile.url, name: out.driveFile.name } : null;
      entry.artifact_id = out.artifactId || null;
      for (const e of out.errors) problems.push(`${document.doc.name}: ${e}`);
      if (out.artifactId) {
        published.push(document.doc.key);
        log.info(`Release export: ${document.doc.name} passed the release check and was published`, { report_id: job.reportId, artifact_id: out.artifactId });
      }
    } else {
      const file = await fileHeldCopy({ document, folderId });
      entry.status = 'held';
      entry.drive_file = file ? { id: file.fileId, url: file.url, name: file.name } : null;
      held.push(document.doc.key);
      log.warn(`Release export: ${document.doc.name} HELD by the release check — not uploaded to Plextrac`, {
        report_id: job.reportId, reasons: v.blockers.map((b) => b.message).join(' | ').slice(0, 900),
      });
    }
    entries.push(entry);
  }

  let hold = previous;
  if (held.length || previous) {
    try {
      if (previous) {
        // A document re-held after an earlier version went out keeps that version's
        // artifact id, so whatever replaces it later removes it.
        const merged = previous.documents.map((d) => {
          const e = entries.find((x) => x.key === d.key);
          if (!e) return d;
          return e.status === 'held' && d.artifact_id ? { ...e, artifact_id: d.artifact_id, earlier_version_live: true } : e;
        });
        for (const e of entries) if (!merged.some((d) => d.key === e.key)) merged.push(e);
        await store.updateHold(previous.hold_id, {
          documents: merged, status: merged.some((d) => d.status === 'held') ? 'held' : 'resolved', updated_at: new Date(),
        });
        hold = await store.getHold(previous.hold_id);
      } else {
        hold = await store.createHold({
          report_id: String(job.reportId), client_id: String(job.clientId), client_name: job.clientName, report_name: job.reportName,
          version: job.version ?? null, reason, exported_at: job.exportedAt, folder_id: folderId,
          document_date: job.documentDate || null,
          documents: entries, cost: check.cost, notes: check.notes, slack: { channel, ts: threadTs },
        });
      }
    } catch (err) {
      log.error('Release check: could not record the hold', { report_id: job.reportId, reason: err.message });
      problems.push(`The held documents could not be recorded, so their buttons won't work: ${err.message}`);
    }
  }

  return { published, held, problems, hold, check, entries };
}

// ── Slack ─────────────────────────────────────────────────────────────────────

const button = (text, actionId, value, extra = {}) => ({
  type: 'button', text: { type: 'plain_text', text: clip(text, 75) }, action_id: actionId, value: JSON.stringify(value), ...extra,
});
const confirm = (title, text) => ({
  title: { type: 'plain_text', text: title }, text: { type: 'mrkdwn', text: clip(text, 300) },
  confirm: { type: 'plain_text', text: 'Yes' }, deny: { type: 'plain_text', text: 'Cancel' },
});

/**
 * The release thread's message for a check: what passed, what is held and why, and the
 * buttons. `title` overrides the first line (re-checks).
 */
function buildReleaseMessage({ hold, entries, check, title }) {
  const held = entries.filter((e) => e.status === 'held');
  const passed = entries.filter((e) => e.status === 'published');
  const cost = check?.cost ? ` · check cost ${formatGbp(check.cost.gbp)}` : '';
  const head = title || (held.length
    ? `:octagonal_sign: *Release check: ${held.length} of ${entries.length} document${entries.length === 1 ? '' : 's'} held* — not on Plextrac, so the client can't see ${held.length === 1 ? 'it' : 'them'}.`
    : `:white_check_mark: *Release check passed* — ${entries.length === 1 ? 'the document is' : `all ${entries.length} documents are`} on Plextrac.`);
  const blocks = [{ type: 'section', text: { type: 'mrkdwn', text: `${head}${cost}` } }];
  if (passed.length && held.length) {
    blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `Published: ${passed.map((e) => esc(e.name)).join(', ')}` }] });
  }
  const h = hold?.hold_id;
  for (const e of held) {
    const reasons = e.blockers.slice(0, 6).map((b) => `• ${esc(b.message)}${b.quote ? `\n    _"${esc(clip(b.quote, 160))}"_` : ''}`).join('\n');
    const link = (e.drive_file?.url ? ` (<${e.drive_file.url}|held copy in Drive>)` : '')
      + (e.earlier_version_live ? ' — _the earlier version is still on Plextrac_' : '');
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text: clip(`*${esc(e.name)}*${link}\n${reasons}${e.blockers.length > 6 ? `\n• …and ${e.blockers.length - 6} more` : ''}`, 2900) } });
    if (!h) continue;
    (e.fixes || []).slice(0, 5).forEach((f, i) => {
      blocks.push({
        type: 'section',
        text: { type: 'mrkdwn', text: clip(`Fix in *${esc(f.target.label)}*: ~${esc(clip(f.before, 300))}~ → ${esc(clip(f.after, 300))}`, 2900) },
        accessory: button('Apply fix', ACTIONS.applyFix, { h, k: e.key, i }, {
          confirm: confirm('Apply this fix?', 'Backs the report up, makes this edit in Plextrac (revertable), re-renders the documents and publishes what passes.'),
        }),
      });
    });
    const actions = [
      button('Re-check & publish', ACTIONS.recheck, { h, k: e.key }, { style: 'primary' }),
      button('Publish anyway', ACTIONS.publishAnyway, { h, k: e.key }, {
        style: 'danger', confirm: confirm(`Publish the ${e.name} as it is?`, 'The held PDF goes onto Plextrac unchanged, where the client can see it. Ben, Punit and Alice only.'),
      }),
    ];
    if (e.clean_result) {
      actions.push(button('Approve clean-result letter', ACTIONS.approveClean, { h, k: e.key }, {
        confirm: confirm('Approve the clean-result letter?', 'The letter will say "Cognisys Group did not identify any security issues". Ben, Punit and Alice only.'),
      }));
    }
    blocks.push({ type: 'actions', elements: actions });
  }
  const warnings = entries.flatMap((e) => (e.warnings || []).filter((w) => w.code !== 'no_text').map((w) => `• ${esc(e.name)}: ${esc(w.message)}`));
  if (warnings.length) {
    blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: clip(`Worth a look (not held):\n${warnings.slice(0, 8).join('\n')}${warnings.length > 8 ? `\n…and ${warnings.length - 8} more` : ''}`, 2900) }] });
  }
  for (const n of check?.notes || []) blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `:information_source: ${esc(n)}` }] });
  const text = held.length ? `Release check: ${held.length} document(s) held` : 'Release check passed';
  return { text, blocks };
}

async function postReleaseMessage({ channel, threadTs, message }) {
  const where = channel || fallbackChannel();
  if (!where) return null;
  try {
    return await slack.postBlocks(where, { ...message, threadTs: channel ? threadTs : null });
  } catch (err) {
    log.error('Release check: could not post to Slack', { reason: err.message });
    return null;
  }
}

// ── Actions on a hold ─────────────────────────────────────────────────────────

const docsFor = (keys) => DOCUMENTS.filter((d) => keys.includes(d.key));

// Re-renders the given documents and runs them back through the check and filing. A
// document already on Plextrac that is re-rendered has its old artifact removed once
// the new one is up.
async function rerender(hold, keys, { store, title }) {
  return withTaskLock(`release-exports:${hold.report_id}`, async () => {
    const previous = await store.getHold(hold.hold_id);
    const exportedAt = previous.folder_id ? reportExport.claimFileTime(previous.folder_id, new Date()) : new Date();
    const job = {
      clientId: previous.client_id, reportId: previous.report_id, clientName: previous.client_name,
      reportName: previous.report_name, version: previous.version, exportedAt,
      documentDate: previous.document_date ? new Date(previous.document_date) : null,
    };
    const made = await Promise.all(await clientDocuments.startClientDocuments({
      clientId: job.clientId, reportId: job.reportId, exportedAt, documents: docsFor(keys),
      version: previous.version, approvedCleanResult: Boolean(previous.approved_clean_result),
      // A held document re-made from its buttons keeps the date it was first made with.
      documentDate: previous.document_date ? new Date(previous.document_date) : null,
    }));
    const problems = made.filter((d) => !d.ok).map((d) => `${d.doc.name}: ${d.error}`);
    const ok = made.filter((d) => d.ok);
    const out = await fileCheckedRelease({
      job, documents: ok, folderId: previous.folder_id, reason: previous.reason || 'release', store, previous,
      channel: previous.slack?.channel, threadTs: previous.slack?.ts,
    });
    // Remove superseded artifacts.
    for (const key of out.published) {
      const old = previous.documents.find((d) => d.key === key);
      const now = out.entries.find((e) => e.key === key);
      if (old?.artifact_id && String(old.artifact_id) !== String(now?.artifact_id)) {
        await api.deleteArtifact(old.artifact_id).then(
          () => log.info('Release check: superseded artifact removed', { report_id: job.reportId, artifact_id: old.artifact_id }),
          (err) => out.problems.push(`The old ${old.name} is still on Plextrac (artifact ${old.artifact_id}) — remove it by hand: ${err.message}`),
        );
      }
    }
    const message = buildReleaseMessage({ hold: out.hold, entries: out.entries, check: out.check, title });
    if (problems.length || out.problems.length) {
      message.blocks.push({ type: 'section', text: { type: 'mrkdwn', text: clip(`:warning: ${[...problems, ...out.problems].map(esc).join('\n')}`, 2900) } });
    }
    await postReleaseMessage({ channel: previous.slack?.channel, threadTs: previous.slack?.ts, message });
    return { ...out, problems: [...problems, ...out.problems] };
  });
}

const actorLabel = (actor) => actor?.name || actor?.email || 'someone';

async function recheckHold(holdId, { actor, store = defaultStore() } = {}) {
  const hold = await store.getHold(holdId);
  if (!hold) return { ok: false, error: 'This hold no longer exists.' };
  const keys = hold.documents.filter((d) => d.status === 'held').map((d) => d.key);
  if (!keys.length) return { ok: false, error: 'Nothing is held any more.' };
  await store.logHold(holdId, { actor, action: 'recheck', detail: keys });
  const out = await rerender(hold, keys, { store, title: `:arrows_counterclockwise: *Re-checked* by ${esc(actorLabel(actor))}` });
  return { ok: true, published: out.published, held: out.held };
}

async function publishAnyway(holdId, key, { actor, store = defaultStore() } = {}) {
  if (!actor?.canOverride) return { ok: false, error: 'Only Ben, Punit or Alice can publish a held document as it is.' };
  const hold = await store.getHold(holdId);
  const entry = hold?.documents.find((d) => d.key === key);
  if (!entry || entry.status !== 'held') return { ok: false, error: 'That document is not held.' };
  if (!entry.drive_file?.id) return { ok: false, error: 'The held copy is not in Drive, so it can\'t be published as it is. Use Re-check & publish.' };
  const { buffer } = await drive.downloadFileById(entry.drive_file.id);
  const doc = DOCUMENTS.find((d) => d.key === key) || { key, name: entry.name };
  const out = await clientDocuments.publishClientDocument({
    document: { doc, buffer, filename: entry.filename }, folderId: hold.folder_id,
    clientId: hold.client_id, reportId: hold.report_id, reason: `${hold.reason || 'release'} (published over the release check by ${actorLabel(actor)})`,
  });
  if (!out.artifactId) return { ok: false, error: out.errors.join('; ') || 'not uploaded' };
  if (entry.artifact_id && String(entry.artifact_id) !== String(out.artifactId)) {
    await api.deleteArtifact(entry.artifact_id).catch((err) => log.error('Release check: superseded artifact not removed', { artifact_id: entry.artifact_id, reason: err.message }));
  }
  const documents = hold.documents.map((d) => (d.key === key ? {
    ...d, status: 'published_override', artifact_id: out.artifactId, earlier_version_live: false,
    drive_file: out.driveFile ? { id: out.driveFile.fileId, url: out.driveFile.url, name: out.driveFile.name } : d.drive_file,
  } : d));
  await store.updateHold(holdId, { documents, status: documents.some((d) => d.status === 'held') ? 'held' : 'resolved' });
  await store.logHold(holdId, { actor, action: 'publish_anyway', detail: key });
  log.warn('Release check overridden: held document published as it is', { report_id: hold.report_id, document: key, by: actorLabel(actor) });
  await postReleaseMessage({
    channel: hold.slack?.channel, threadTs: hold.slack?.ts,
    message: { text: 'Published anyway', blocks: [{ type: 'section', text: { type: 'mrkdwn', text: `:white_check_mark: *${esc(entry.name)}* published as it is by ${esc(actorLabel(actor))}, over the release check.` } }] },
  });
  return { ok: true };
}

async function approveCleanResult(holdId, { actor, store = defaultStore() } = {}) {
  if (!actor?.canOverride) return { ok: false, error: 'Only Ben, Punit or Alice can approve a clean-result letter.' };
  const hold = await store.getHold(holdId);
  if (!hold) return { ok: false, error: 'This hold no longer exists.' };
  await store.updateHold(holdId, { approved_clean_result: true, approved_clean_result_by: actor });
  await store.logHold(holdId, { actor, action: 'approve_clean_result' });
  const out = await rerender(hold, ['letter-of-attestation'], { store, title: `:white_check_mark: *Clean-result letter approved* by ${esc(actorLabel(actor))}` });
  return { ok: true, published: out.published, held: out.held };
}

/**
 * Makes a correction the check found, then re-renders and re-files all the documents.
 * The edit is recorded as a QA run (round "release"), so it shows in the QA Edits page
 * and reverts like any other.
 */
async function applyFix(holdId, key, index, { actor, store = defaultStore(), plextrac = api, backup = backupBeforeEdit } = {}) {
  const hold = await store.getHold(holdId);
  const fix = hold?.documents.find((d) => d.key === key)?.fixes?.[index];
  if (!fix) return { ok: false, error: 'That fix no longer exists.' };
  if (fix.applied) return { ok: false, error: 'That fix has already been applied.' };

  const report = await plextrac.getReport(hold.client_id, hold.report_id);
  let finding = null;
  if (fix.target.kind === 'finding') finding = await plextrac.getFinding(hold.client_id, hold.report_id, fix.target.finding_id);
  const targets = T.readTargets(report, finding ? [finding] : []);
  const target = targets.find((t) => t.key === fix.target_key);
  if (!target) return { ok: false, error: 'The field the fix is for is not in the report any more.' };
  const at = target.text.indexOf(fix.before);
  if (at < 0 || target.text.indexOf(fix.before, at + 1) >= 0) {
    return { ok: false, error: 'The text the fix replaces has changed in Plextrac since the check. Use Re-check & publish.' };
  }
  const nextText = target.text.slice(0, at) + fix.after + target.text.slice(at + fix.before.length);
  const next = T.restoreImages(nextText, target.images);

  const run = await store.createRun({
    report_id: String(hold.report_id), client_id: String(hold.client_id), client_name: hold.client_name, report_name: hold.report_name,
    round: 'release', mode: 'apply', requested_by: actor, slack: hold.slack, hold_id: holdId,
  });
  const snapshot = { report, findings: finding ? [finding] : [], taken_at: new Date() };
  const b = await backup({ clientId: hold.client_id, clientName: hold.client_name, reportId: hold.report_id, reportName: hold.report_name, snapshot, round: 'release-fix' });
  if (!b.ok) {
    await store.updateRun(run.run_id, { status: 'failed', error: `backup failed: ${b.error}`, finished_at: new Date() });
    return { ok: false, error: `The report could not be backed up first, so nothing was changed: ${b.error}` };
  }
  const outcome = (await writeTargets({ clientId: hold.client_id, reportId: hold.report_id, writes: [{ target, expected: target.raw, next }], plextrac })).get(target.key);
  if (outcome?.status !== 'written') {
    await store.updateRun(run.run_id, { status: 'failed', error: outcome?.error || outcome?.status, finished_at: new Date(), backup: b });
    return { ok: false, error: `Plextrac was not changed: ${outcome?.error || outcome?.status}` };
  }
  const edit = {
    edit_id: store.newId('qaedit'), run_id: run.run_id, report_id: String(hold.report_id), client_id: String(hold.client_id),
    target_key: target.key, target: fix.target, category: fix.category, reason: fix.reason, before: fix.before, after: fix.after,
    status: 'applied', applied_by: actor,
  };
  await store.addField({ run_id: run.run_id, report_id: String(hold.report_id), target_key: target.key, target: fix.target, original: target.raw, expected: outcome.stored ?? next });
  await store.addEdits([edit]);
  await store.updateRun(run.run_id, {
    status: 'done', finished_at: new Date(), backup: b, counts: { applied: 1, rejected: 0, reverted: 0, flags: 0, suggestions: 0 },
  });
  const documents = hold.documents.map((d) => (d.key === key
    ? { ...d, fixes: d.fixes.map((f, i) => (i === index ? { ...f, applied: true, edit_id: edit.edit_id } : f)) } : d));
  await store.updateHold(holdId, { documents });
  await store.logHold(holdId, { actor, action: 'apply_fix', detail: { key, index, edit_id: edit.edit_id } });
  log.info('Release check: fix applied in Plextrac', { report_id: hold.report_id, edit_id: edit.edit_id, by: actorLabel(actor) });

  const out = await rerender(hold, hold.documents.map((d) => d.key), {
    store, title: `:wrench: *Fix applied* by ${esc(actorLabel(actor))} in ${esc(fix.target.label)} (<${b.url || '#'}|backup>) — documents re-made`,
  });
  return { ok: true, edit_id: edit.edit_id, published: out.published, held: out.held };
}

module.exports = {
  enabled, fileCheckedRelease, buildReleaseMessage, postReleaseMessage,
  recheckHold, publishAnyway, approveCleanResult, applyFix, ACTIONS, HELD_FOLDER,
};
