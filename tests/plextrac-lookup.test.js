const assert = require('assert');

// Stub Plextrac: lib/plextrac-lookup calls through the api module object at runtime.
const api = require('../lib/plextrac-api');
const logger = require('../lib/logger');
logger.info = () => {};
logger.warn = () => {};

const { resolveClientAndReport } = require('../lib/plextrac-lookup');

// The Usercentrics case: three reports named "Black Box | October 2026" under one
// client after a merge/re-import — an empty Draft, the pre-merge Draft copy and the
// live imported report that was Published.
let clients;
let reports;
let fetched;
function reset() {
  clients = [{ id: 'c1', data: [46772, 'Usercentrics '] }];
  reports = {
    46772: [
      { data: [864750957, 'Black Box | October 2026'], cuid: 'cuid-empty', status: 'Draft' },
      { data: [326671546, 'Black Box | October 2026'], cuid: 'cuid-old', status: 'Draft' },
      { data: [518001832, 'Black Box | October 2026'], cuid: 'cuid-live', status: 'Published' },
      { data: [938170636, 'External'], cuid: 'cuid-ext', status: 'Published' },
    ],
  };
  fetched = [];
  api.listClients = async () => clients;
  api.listClientReports = async (clientId) => (reports[clientId] || []).map(({ data }) => ({ data }));
  api.getReport = async (clientId, reportId) => {
    fetched.push(reportId);
    const r = (reports[clientId] || []).find((x) => x.data[0] === reportId);
    return r ? { id: reportId, cuid: r.cuid, status: r.status } : null;
  };
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('duplicate report names: picks the report whose cuid changed, not the first', async () => {
  const ids = await resolveClientAndReport({ clientName: 'Usercentrics', reportName: 'Black Box | October 2026', cuid: 'cuid-live' });
  assert.deepStrictEqual(ids, { clientId: 46772, reportId: 518001832 });
});

test('duplicate report names: a cuid none of them carry resolves to null, not a guess', async () => {
  const ids = await resolveClientAndReport({ clientName: 'Usercentrics', reportName: 'Black Box | October 2026', cuid: 'cuid-elsewhere' });
  assert.strictEqual(ids, null);
});

test('duplicate report names with no cuid resolve to null', async () => {
  const ids = await resolveClientAndReport({ clientName: 'Usercentrics', reportName: 'Black Box | October 2026' });
  assert.strictEqual(ids, null);
});

test('a unique report name resolves without fetching any report', async () => {
  const ids = await resolveClientAndReport({ clientName: 'Usercentrics', reportName: 'External', cuid: 'cuid-ext' });
  assert.deepStrictEqual(ids, { clientId: 46772, reportId: 938170636 });
  assert.deepStrictEqual(fetched, []);
});

test('duplicates spread across duplicate client records are told apart too', async () => {
  clients.push({ id: 'c2', data: [50001, 'Usercentrics'] });
  reports[50001] = [{ data: [700, 'Black Box | October 2026'], cuid: 'cuid-other-client', status: 'Published' }];
  const ids = await resolveClientAndReport({ clientName: 'Usercentrics', reportName: 'Black Box | October 2026', cuid: 'cuid-other-client' });
  assert.deepStrictEqual(ids, { clientId: 50001, reportId: 700 });
});

test('unknown client and unknown report name still resolve to null', async () => {
  assert.strictEqual(await resolveClientAndReport({ clientName: 'Nobody', reportName: 'x', cuid: 'c' }), null);
  assert.strictEqual(await resolveClientAndReport({ clientName: 'Usercentrics', reportName: 'Missing', cuid: 'c' }), null);
});

(async () => {
  console.log('plextrac-lookup:');
  let failed = 0;
  for (const t of tests) {
    reset();
    try {
      await t.fn();
      console.log(`  ✓ ${t.name}`);
    } catch (err) {
      failed++;
      console.log(`  ✗ ${t.name}\n    ${err.message}`);
    }
  }
  if (failed) process.exit(1);
})();
