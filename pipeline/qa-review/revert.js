// Undoing QA edits: one edit, or everything a run changed.
//
// A revert only goes through while the field in Plextrac still holds exactly what QA
// (or an earlier revert) last wrote. If a person has changed it since, the revert is a
// conflict: it returns the three versions (before QA, after QA, now) and does nothing
// unless forced. A forced single-edit revert swaps QA's text back within the current
// field (keeping the person's other changes) when QA's text is still there; a forced
// revert-all puts the field back exactly as it was before the run.
//
// The full fallback is the .ptrac taken before the run (Plextrac → Import Report).

const api = require('../../lib/plextrac-api');
const log = require('../../lib/logger');
const { defaultStore } = require('../../lib/qa-run-store');
const T = require('./targets');
const { writeTargets } = require('./apply');

function swapBack(raw, edit) {
  const { text, images } = T.tokeniseImages(raw);
  if (!text.includes(edit.after)) return null;
  const next = edit.replace_all ? text.split(edit.after).join(edit.before) : text.replace(edit.after, () => edit.before);
  return T.restoreImages(next, images);
}

// The target in the shape apply.js writes.
function targetFor(field) {
  const t = field.target;
  return {
    key: field.target_key, kind: t.kind, label: t.label, field: t.field,
    findingId: t.finding_id, findingTitle: t.finding_title,
  };
}

async function currentOf(target, { clientId, reportId, plextrac }) {
  if (target.kind === 'finding') return T.currentValue(target, { finding: await plextrac.getFinding(clientId, reportId, target.findingId) });
  return T.currentValue(target, { report: await plextrac.getReport(clientId, reportId) });
}

/**
 * @returns {Promise<{ok: boolean, status: 'reverted'|'conflict'|'error', conflict?, error?}>}
 */
async function revertEdit(editId, { force = false, actor = null, store = defaultStore(), plextrac = api } = {}) {
  const edit = await store.getEdit(editId);
  if (!edit) return { ok: false, status: 'error', error: 'no such edit' };
  if (edit.status === 'reverted') return { ok: true, status: 'reverted', already: true };
  if (edit.status !== 'applied') return { ok: false, status: 'error', error: `this edit was ${edit.status}, not applied` };
  const field = await store.getField(edit.run_id, edit.target_key);
  if (!field) return { ok: false, status: 'error', error: 'no record of the field this edit changed' };
  const target = targetFor(field);
  const ctx = { clientId: edit.client_id, reportId: edit.report_id, plextrac };

  const current = await currentOf(target, ctx);
  const conflicted = String(current ?? '') !== String(field.expected ?? '');
  if (conflicted && !force) {
    return { ok: false, status: 'conflict', conflict: { before_qa: field.original, after_qa: field.expected, current } };
  }
  const next = swapBack(current ?? '', edit);
  if (next === null) {
    return { ok: false, status: 'error', error: 'QA\'s text is no longer in the field, so there is nothing to revert. Restore the field by hand, or use Revert all with force.' };
  }
  const out = await writeTargets({ ...ctx, writes: [{ target, expected: current, next }], force: true });
  const r = out.get(target.key);
  if (r?.status !== 'written') return { ok: false, status: 'error', error: r?.error || 'not written' };
  await store.updateField(edit.run_id, edit.target_key, { expected: r.stored ?? next });
  await store.updateEdit(editId, { status: 'reverted', reverted_by: actor, reverted_at: new Date(), reverted_forced: conflicted });
  await bumpReverted(store, edit.run_id);
  log.info('QA edit reverted', { edit_id: editId, run_id: edit.run_id, report_id: edit.report_id, by: actor?.email || actor?.name || null, forced: conflicted });
  return { ok: true, status: 'reverted' };
}

async function bumpReverted(store, runId) {
  const edits = await store.editsForRun(runId);
  const run = await store.getRun(runId);
  if (run) await store.updateRun(runId, { counts: { ...run.counts, reverted: edits.filter((e) => e.status === 'reverted').length } });
}

/**
 * Reverts every applied edit of a run, field by field (each field back to how it was
 * before the run). Fields a person has changed since are conflicts unless `force`.
 */
async function revertRun(runId, { force = false, actor = null, store = defaultStore(), plextrac = api } = {}) {
  const run = await store.getRun(runId);
  if (!run) return { ok: false, error: 'no such run', reverted: 0, conflicts: [] };
  const edits = (await store.editsForRun(runId)).filter((e) => e.status === 'applied');
  const keys = [...new Set(edits.map((e) => e.target_key))];
  const conflicts = [];
  const errors = [];
  let reverted = 0;
  for (const key of keys) {
    const field = await store.getField(runId, key);
    if (!field) { errors.push(`${key}: no field record`); continue; }
    const target = targetFor(field);
    const ctx = { clientId: run.client_id, reportId: run.report_id, plextrac };
    try {
      const current = await currentOf(target, ctx);
      const conflicted = String(current ?? '') !== String(field.expected ?? '');
      const mine = edits.filter((e) => e.target_key === key);
      if (conflicted && !force) {
        for (const e of mine) conflicts.push({ edit_id: e.edit_id, target_label: target.label, before_qa: field.original, after_qa: field.expected, current });
        continue;
      }
      const out = await writeTargets({ ...ctx, writes: [{ target, expected: current, next: field.original }], force: true });
      const r = out.get(key);
      if (r?.status !== 'written') { errors.push(`${target.label}: ${r?.error || 'not written'}`); continue; }
      await store.updateField(runId, key, { expected: r.stored ?? field.original });
      for (const e of mine) {
        await store.updateEdit(e.edit_id, { status: 'reverted', reverted_by: actor, reverted_at: new Date(), reverted_forced: conflicted });
        reverted += 1;
      }
    } catch (err) {
      errors.push(`${target.label}: ${err.message}`);
    }
  }
  await bumpReverted(store, runId);
  log.info('QA run reverted', { run_id: runId, report_id: run.report_id, reverted, conflicts: conflicts.length, errors: errors.length, by: actor?.email || null });
  return { ok: !errors.length && !conflicts.length, reverted, conflicts, errors };
}

module.exports = { revertEdit, revertRun, swapBack };
