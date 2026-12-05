// Writes field values back to Plextrac, for QA edits and for reverts.
//
// Each write says what the field is expected to hold now (`expected`) and what it
// should hold after (`next`). The object is fetched fresh, and a field that no longer
// holds `expected` is a conflict and is not written (unless `force`), so QA never
// silently overwrites a person's change. Narratives and the report's custom fields go
// in one report PUT; each finding is a PUT of the whole finding object (Plextrac
// rejects partial ones) with only description / recommendations changed.
//
// Every write is read back: what Plextrac stored is returned as `stored`, and becomes
// the expected value for any later revert.
//
// Plextrac rewrites hyphens in a finding's tags to underscores on every save, which
// can't be undone through the API, so a finding with a hyphenated tag is never saved
// here: its edits are skipped and flagged.

const api = require('../../lib/plextrac-api');
const { currentValue, reportPayload } = require('./targets');

const same = (a, b) => String(a ?? '') === String(b ?? '');

/**
 * @param {object} args
 * @param {Array<{target, expected: string, next: string}>} args.writes
 * @param {boolean} [args.force]
 * @param {object} [args.plextrac]  api override (tests)
 * @returns {Promise<Map<string, {status: 'written'|'conflict'|'skipped'|'error', current?, stored?, error?}>>}
 *   keyed by target key
 */
async function writeTargets({ clientId, reportId, writes, force = false, plextrac = api }) {
  const results = new Map();
  const reportWrites = writes.filter((w) => w.target.kind !== 'finding');
  const byFinding = new Map();
  for (const w of writes.filter((x) => x.target.kind === 'finding')) {
    const id = String(w.target.findingId);
    if (!byFinding.has(id)) byFinding.set(id, []);
    byFinding.get(id).push(w);
  }

  if (reportWrites.length) {
    try {
      const report = await plextrac.getReport(clientId, reportId);
      const go = [];
      for (const w of reportWrites) {
        const current = currentValue(w.target, { report });
        if (current === undefined) results.set(w.target.key, { status: 'error', error: 'the field no longer exists in Plextrac' });
        else if (!force && !same(current, w.expected)) results.set(w.target.key, { status: 'conflict', current });
        else go.push(w);
      }
      if (go.length) {
        const values = Object.fromEntries(go.map((w) => [w.target.key, w.next]));
        await plextrac.updateReport(clientId, reportId, reportPayload(report, go.map((w) => w.target), values));
        const after = await plextrac.getReport(clientId, reportId);
        for (const w of go) results.set(w.target.key, { status: 'written', stored: currentValue(w.target, { report: after }) });
      }
    } catch (err) {
      for (const w of reportWrites) if (!results.has(w.target.key)) results.set(w.target.key, { status: 'error', error: err.message });
    }
  }

  for (const [findingId, list] of byFinding) {
    try {
      const finding = await plextrac.getFinding(clientId, reportId, findingId);
      if (!finding || typeof finding !== 'object') throw new Error(`Plextrac returned no finding ${findingId}`);
      if ((finding.tags || []).some((t) => String(t).includes('-'))) {
        for (const w of list) {
          results.set(w.target.key, { status: 'skipped', error: 'the finding has a hyphenated tag, which Plextrac would rewrite on save' });
        }
        continue;
      }
      const go = [];
      for (const w of list) {
        const current = currentValue(w.target, { finding });
        if (!force && !same(current, w.expected)) results.set(w.target.key, { status: 'conflict', current });
        else go.push(w);
      }
      if (!go.length) continue;
      const payload = structuredClone(finding);
      for (const w of go) payload[w.target.field] = w.next;
      await plextrac.updateFinding(clientId, reportId, findingId, payload);
      const after = await plextrac.getFinding(clientId, reportId, findingId);
      for (const w of go) results.set(w.target.key, { status: 'written', stored: currentValue(w.target, { finding: after }) });
    } catch (err) {
      for (const w of list) if (!results.has(w.target.key)) results.set(w.target.key, { status: 'error', error: err.message });
    }
  }
  return results;
}

module.exports = { writeTargets };
