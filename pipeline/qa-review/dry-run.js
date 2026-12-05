// A read-only run of the whole pipeline on a real report: the AI QA in check mode, the
// three client documents made locally, and the release check on them. Nothing is
// written anywhere but the output folder: readOnly() replaces every function that
// could change Plextrac, Drive or Slack in this process with one that throws.
//
// Used by scripts/qa-dry-run.js (calibration and the pre-launch dry run).

const fs = require('fs');
const path = require('path');
const api = require('../../lib/plextrac-api');
const drive = require('../../lib/google-drive');
const slack = require('../../lib/slack');

const PLEXTRAC_WRITES = [
  'createClient', 'updateClient', 'createReport', 'updateReport', 'deleteReport', 'deleteClient', 'exportReportPtrac',
  'importReportPtrac', 'exportReport', 'uploadReportArtifact', 'deleteArtifact', 'updateFinding', 'bulkCreateUsers',
  'assignClientUsers',
];
const DRIVE_WRITES = ['uploadFile', 'uploadToFolder', 'ensureFolder', 'ensureSequencedFolder', 'ensureFolderPath', 'resolveFolder'];
const SLACK_WRITES = ['postMessage', 'postReply', 'updateMessage', 'deleteMessage', 'addReaction', 'postToResponseUrl', 'postBlocks', 'updateBlocks'];

let locked = false;

/** Makes this process unable to change Plextrac, Drive or Slack. Irreversible. */
function readOnly() {
  if (locked) return;
  locked = true;
  const block = (what) => async () => { throw new Error(`dry run: ${what} is blocked`); };
  for (const f of PLEXTRAC_WRITES) if (typeof api[f] === 'function') api[f] = block(`Plextrac ${f}`);
  for (const f of DRIVE_WRITES) if (typeof drive[f] === 'function') drive[f] = block(`Drive ${f}`);
  for (const f of SLACK_WRITES) if (typeof slack[f] === 'function') slack[f] = block(`Slack ${f}`);
  const raw = api.raw;
  api.raw = async (method, ...rest) => {
    if (String(method).toLowerCase() !== 'get') throw new Error(`dry run: Plextrac ${method} is blocked`);
    return raw(method, ...rest);
  };
  const rawBinary = api.rawBinary;
  api.rawBinary = async (method, ...rest) => {
    if (String(method).toLowerCase() !== 'get') throw new Error(`dry run: Plextrac ${method} is blocked`);
    return rawBinary(method, ...rest);
  };
}

const safe = (s) => String(s ?? '').replace(/[\\/:*?"<>|]+/g, '-').replace(/\s+/g, ' ').trim().slice(0, 80);

/**
 * @returns {Promise<{qa, release, folder, costGbp}>}
 */
async function dryRunReport({ clientId, reportId, outDir, release = true, qa = true }) {
  readOnly();
  // Loaded after readOnly so nothing captured an unguarded function first.
  const { runQa } = require('./run');
  const { createStore, memoryBackend } = require('../../lib/qa-run-store');
  const clientDocuments = require('../client-documents');
  const { checkRelease } = require('../release-qa');

  const store = createStore(memoryBackend());
  const out = { qa: null, release: null, folder: null, costGbp: 0, documents: [] };

  if (qa) {
    out.qa = await runQa({
      clientId, reportId, round: 'first', mode: 'check', store,
      backup: async () => ({ ok: false, error: 'dry run' }),
    });
    out.costGbp += out.qa.run.cost?.gbp || 0;
  }

  const name = out.qa ? `${safe(out.qa.clientName)} - ${safe(out.qa.report.name)} (${reportId})` : `report ${reportId}`;
  out.folder = path.join(outDir, name);
  fs.mkdirSync(out.folder, { recursive: true });

  if (release) {
    const made = await Promise.all(await clientDocuments.startClientDocuments({ clientId, reportId, exportedAt: new Date() }));
    const ok = made.filter((d) => d.ok);
    for (const d of ok) fs.writeFileSync(path.join(out.folder, d.filename), d.buffer);
    out.documents = made.map((d) => ({ key: d.doc.key, ok: d.ok, error: d.error || null, pages: d.pages?.length ?? null, notices: d.notices || [] }));
    const check = await checkRelease({ clientId, reportId, documents: ok });
    out.release = check;
    out.costGbp += check.cost?.gbp || 0;
  }

  const record = {
    qa: out.qa && {
      run: out.qa.run, counts: out.qa.counts, notes: out.qa.notes, emptyFields: out.qa.emptyFields,
      edits: out.qa.edits, flags: out.qa.flags, suggestions: out.qa.suggestions,
    },
    documents: out.documents,
    release: out.release && {
      cost: out.release.cost, notes: out.release.notes, counts: out.release.counts,
      verdicts: Object.fromEntries(out.release.verdicts),
    },
    cost_gbp: out.costGbp,
  };
  fs.writeFileSync(path.join(out.folder, 'dry-run.json'), JSON.stringify(record, null, 2));
  return out;
}

module.exports = { readOnly, dryRunReport, PLEXTRAC_WRITES };
