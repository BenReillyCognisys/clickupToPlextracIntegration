// Records of the automated QA: every run, every edit it made (with what the field held
// before and after, so it can be reverted), every flag and suggestion, and each edited
// field's original and expected text.
//
//   qa_runs    { run_id, report_id, client_id, client_name, report_name, round, mode,
//                status, started_at, finished_at, requested_by, cost, counts, backup,
//                report_url, slack: { channel, ts }, field_hashes, error }
//   qa_edits   { edit_id, run_id, report_id, client_id, target, category, reason,
//                before, after, status, rejected_reason, replace_all,
//                reverted_by, reverted_at }
//   qa_fields  { run_id, report_id, target_key, target, original, expected }
//              original = the field before this run's edits; expected = what QA (or a
//              later revert) last wrote. A revert only goes through while the field in
//              Plextrac still equals `expected` (unless forced).
//   qa_flags   { run_id, report_id, kind: 'flag'|'suggestion', ... }
//   release_holds  { hold_id, report_id, client_id, client_name, report_name, version,
//                reason, exported_at, folder_id, status: 'held'|'resolved', created_at,
//                slack: { channel, ts }, cost, notes,
//                documents: [{ key, name, filename, status: 'published'|'held'|
//                  'published_override', blockers, warnings, fixes, clean_result,
//                  approved_clean_result, drive_file, artifact_id }],
//                history: [{ at, actor, action, detail }] }
//              One per release whose check held a document (pipeline/release-qa).
//
// Two backends with the same interface: MongoDB (the service), and memory (dry runs and
// tests, which must leave no trace in the live database).

const crypto = require('crypto');

const newId = (prefix) => `${prefix}_${crypto.randomBytes(9).toString('base64url')}`;

function memoryBackend() {
  const tables = { qa_runs: [], qa_edits: [], qa_fields: [], qa_flags: [], release_holds: [] };
  const matches = (doc, q) => Object.entries(q).every(([k, v]) => {
    if (v && typeof v === 'object' && '$in' in v) return v.$in.includes(doc[k]);
    return doc[k] === v;
  });
  return {
    async insert(table, doc) { tables[table].push(structuredClone(doc)); },
    async insertMany(table, docs) { for (const d of docs) tables[table].push(structuredClone(d)); },
    async find(table, q = {}, { sort, limit } = {}) {
      let out = tables[table].filter((d) => matches(d, q)).map((d) => structuredClone(d));
      if (sort) {
        const [[key, dir]] = Object.entries(sort);
        out.sort((a, b) => (a[key] < b[key] ? -dir : a[key] > b[key] ? dir : 0));
      }
      return limit ? out.slice(0, limit) : out;
    },
    async findOne(table, q) { return (await this.find(table, q))[0] || null; },
    async update(table, q, set) {
      for (const d of tables[table]) if (matches(d, q)) Object.assign(d, structuredClone(set));
    },
    async push(table, q, field, value) {
      for (const d of tables[table]) if (matches(d, q)) (d[field] ||= []).push(structuredClone(value));
    },
    tables,
  };
}

function mongoBackend() {
  const { getDb } = require('./mongodb');
  let indexed = false;
  const col = async (name) => {
    const db = await getDb();
    if (!indexed) {
      indexed = true;
      await Promise.all([
        db.collection('qa_runs').createIndex({ run_id: 1 }, { unique: true }),
        db.collection('qa_runs').createIndex({ report_id: 1, started_at: -1 }),
        db.collection('qa_edits').createIndex({ edit_id: 1 }, { unique: true }),
        db.collection('qa_edits').createIndex({ report_id: 1 }),
        db.collection('qa_edits').createIndex({ run_id: 1 }),
        db.collection('qa_fields').createIndex({ run_id: 1, target_key: 1 }, { unique: true }),
        db.collection('qa_flags').createIndex({ run_id: 1 }),
        db.collection('release_holds').createIndex({ hold_id: 1 }, { unique: true }),
        db.collection('release_holds').createIndex({ report_id: 1, created_at: -1 }),
      ]).catch(() => {});
    }
    return db.collection(name);
  };
  const strip = ({ _id, ...doc }) => doc;
  return {
    async insert(table, doc) { await (await col(table)).insertOne({ ...doc }); },
    async insertMany(table, docs) { if (docs.length) await (await col(table)).insertMany(docs.map((d) => ({ ...d }))); },
    async find(table, q = {}, { sort, limit } = {}) {
      let cur = (await col(table)).find(q);
      if (sort) cur = cur.sort(sort);
      if (limit) cur = cur.limit(limit);
      return (await cur.toArray()).map(strip);
    },
    async findOne(table, q) {
      const doc = await (await col(table)).findOne(q);
      return doc ? strip(doc) : null;
    },
    async update(table, q, set) { await (await col(table)).updateMany(q, { $set: set }); },
    async push(table, q, field, value) { await (await col(table)).updateMany(q, { $push: { [field]: value } }); },
  };
}

function createStore(backend = mongoBackend()) {
  return {
    backend,
    newId,

    async createRun(run) {
      const doc = { run_id: newId('qarun'), started_at: new Date(), status: 'running', ...run };
      await backend.insert('qa_runs', doc);
      return doc;
    },
    updateRun: (runId, set) => backend.update('qa_runs', { run_id: runId }, set),
    getRun: (runId) => backend.findOne('qa_runs', { run_id: runId }),
    listRuns: ({ reportId, limit = 50 } = {}) => backend.find('qa_runs',
      reportId ? { report_id: String(reportId) } : {}, { sort: { started_at: -1 }, limit }),
    lastRunFor: async (reportId, { mode = 'apply' } = {}) => (await backend.find('qa_runs',
      { report_id: String(reportId), mode, status: 'done' }, { sort: { started_at: -1 }, limit: 1 }))[0] || null,

    addEdits: (edits) => backend.insertMany('qa_edits', edits),
    getEdit: (editId) => backend.findOne('qa_edits', { edit_id: editId }),
    updateEdit: (editId, set) => backend.update('qa_edits', { edit_id: editId }, set),
    editsForRun: (runId) => backend.find('qa_edits', { run_id: runId }),
    editsForReport: (reportId) => backend.find('qa_edits', { report_id: String(reportId) }),

    addField: (field) => backend.insert('qa_fields', field),
    getField: (runId, targetKey) => backend.findOne('qa_fields', { run_id: runId, target_key: targetKey }),
    updateField: (runId, targetKey, set) => backend.update('qa_fields', { run_id: runId, target_key: targetKey }, set),

    addFlags: (flags) => backend.insertMany('qa_flags', flags),
    flagsForRun: (runId) => backend.find('qa_flags', { run_id: runId }),

    async createHold(hold) {
      const doc = { hold_id: newId('hold'), created_at: new Date(), status: 'held', history: [], ...hold };
      await backend.insert('release_holds', doc);
      return doc;
    },
    getHold: (holdId) => backend.findOne('release_holds', { hold_id: holdId }),
    updateHold: (holdId, set) => backend.update('release_holds', { hold_id: holdId }, set),
    logHold: (holdId, entry) => backend.push('release_holds', { hold_id: holdId }, 'history', { at: new Date(), ...entry }),
    holdsForReport: (reportId) => backend.find('release_holds', { report_id: String(reportId) }, { sort: { created_at: -1 } }),
  };
}

let _default = null;
const defaultStore = () => (_default ||= createStore());

module.exports = { createStore, memoryBackend, mongoBackend, defaultStore, newId };
