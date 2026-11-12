const assert = require('assert');

// Read at require time by pipeline/report-export, so it must be set first.
process.env.GOOGLE_DRIVE_REPORTS_FOLDER_ID = 'FOLDER_REPORTS';

// ── Stub the outbound helpers ─────────────────────────────────────────────────
// The pipeline calls through these module objects at runtime, so mutating their
// exports keeps every test off Plextrac, Drive, Slack, Gmail and the renderer.
const api = require('../lib/plextrac-api');
const renderer = require('../lib/pdf-renderer');
const drive = require('../lib/google-drive');
const slack = require('../lib/slack');
const logger = require('../lib/logger');
const reportExport = require('../pipeline/report-export');
const reportEmail = require('../pipeline/report-email');
const retest = require('../pipeline/client-documents/retest');
const fx = require('./fixtures/client-report');

const { parseReportRef, reportVersion, prepareReexport, runReexport } = require('../pipeline/report-reexport');

const PDF = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(32, 0x20)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16, 7)]);

let calls;
let report;
function reset() {
  calls = { uploads: [], artifacts: [], slack: [], emails: [], resolveFolder: [] };
  report = structuredClone(fx.report);
  api.getReport = async () => structuredClone(report);
  api.getClient = async () => structuredClone(fx.clientRecord);
  api.listReportFindings = async () => structuredClone(fx.findings);
  api.getFinding = async (c, r, id) => structuredClone(fx.fullFindings[id]);
  api.rawBinary = async () => ({ buffer: PNG, contentType: 'image/png' });
  api.uploadReportArtifact = async (c, r, file) => {
    calls.artifacts.push({ c, r, filename: file.filename, description: file.description });
    return `ART-${calls.artifacts.length}`;
  };
  api.listReportArtifacts = async () => calls.artifacts.map((_, i) => ({ id: `ART-${i + 1}` }));
  renderer.templateExists = () => true;
  renderer.renderTemplates = async (jobs) => new Map(jobs.map((j) => [j.id, { ok: true, buffer: PDF, warnings: [] }]));
  retest.readRetest = async () => ({ retest: null, notice: null });
  drive.uploadFile = async (args) => { calls.uploads.push(args); return { fileId: `F${calls.uploads.length}`, name: args.filename }; };
  reportExport.resolveReleaseFolder = async (job) => { calls.resolveFolder.push(job); return 'FOLDER_CLIENT_MONTH'; };
  // Anything that would reach Slack or a client's inbox.
  for (const fn of ['postMessage', 'postReply', 'updateMessage', 'addReaction']) {
    if (typeof slack[fn] === 'function') slack[fn] = async (...a) => { calls.slack.push([fn, ...a]); };
  }
  logger.notify = (...a) => { calls.slack.push(['notify', ...a]); };
  logger.notifyQA = (...a) => { calls.slack.push(['notifyQA', ...a]); };
  reportEmail.draftReportEmail = async (...a) => { calls.emails.push(a); };
}

let passed = 0, failed = 0;
function test(description, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { console.log(`  ✓  ${description}`); passed++; })
    .catch((err) => { console.error(`  ✗  ${description}\n       ${err.message}`); failed++; });
}
const eq = (a, b) => assert.deepStrictEqual(a, b);
const quiet = async (fn) => {
  const orig = [console.log, console.warn, console.error];
  console.log = console.warn = console.error = () => {};
  try { return await fn(); } finally { [console.log, console.warn, console.error] = orig; }
};

(async () => {
  console.log('parseReportRef:');

  await test('reads the ids from a Plextrac report URL', () => {
    eq(parseReportRef(['https://cognisys.plextrac.com/client/39283/report/277397777']), { clientId: '39283', reportId: '277397777' });
    eq(parseReportRef(['https://cognisys.plextrac.com/client/39283/report/277397777/readout?tab=findings']), { clientId: '39283', reportId: '277397777' });
  });

  await test('or a client id and a report id', () => {
    eq(parseReportRef(['39283', '277397777']), { clientId: '39283', reportId: '277397777' });
  });

  await test('anything else is null', () => {
    eq(parseReportRef([]), null);
    eq(parseReportRef(['https://cognisys.plextrac.com/client/39283']), null);
    eq(parseReportRef(['abc', '123']), null);
  });

  console.log('\nreportVersion:');

  await test('the raw report\'s custom_field list', () => {
    eq(reportVersion(fx.report), '1.2');
  });

  await test('the other shapes the templates read', () => {
    eq(reportVersion({ custom_fields: [{ label: 'Version', value: '<p>v2.0</p>' }] }), '2.0');
    eq(reportVersion({ fields: { version: { value: '1.3' } } }), '1.3');
    eq(reportVersion({ fields: [{ key: 'version', value: '1.4' }] }), '1.4');
    eq(reportVersion({ version: '1.5' }), '1.5');
  });

  await test('null when unset or blank', () => {
    eq(reportVersion({ custom_field: [{ label: 'Version', value: '<p><br></p>' }] }), null);
    eq(reportVersion({ custom_field: [{ label: 'Report Title', value: 'x' }] }), null);
    eq(reportVersion(null), null);
  });

  console.log('\nprepareReexport:');

  await test('client, report and version from Plextrac', async () => {
    reset();
    eq(await prepareReexport({ clientId: 12, reportId: 34 }), {
      clientId: '12', reportId: '34', clientName: 'Acme Corp',
      reportName: 'Web Application Penetration Test', version: '1.2', versionSource: 'report',
    });
  });

  await test('--version overrides the report\'s field', async () => {
    reset();
    const p = await prepareReexport({ clientId: 12, reportId: 34, version: 'v1.3' });
    eq([p.version, p.versionSource], ['1.3', 'set']);
  });

  await test('refuses a report with no version', async () => {
    reset();
    report.custom_field = report.custom_field.filter((f) => f.label !== 'Version');
    await assert.rejects(prepareReexport({ clientId: 12, reportId: 34 }), /no Version set/);
  });

  await test('refuses a report that belongs to another client', async () => {
    reset();
    await assert.rejects(prepareReexport({ clientId: 99, reportId: 34 }), /belongs to client 12/);
  });

  console.log('\nrunReexport — the documents, end to end:');

  await test('every file is named "<name> <timestamp> version <v>.pdf", in Drive and on Plextrac', async () => {
    reset();
    const prepared = await prepareReexport({ clientId: 12, reportId: 34 });
    const { summary, problems } = await quiet(() => runReexport(prepared));
    eq(problems, []);
    eq([summary.drive_files, summary.plextrac_artifacts], [3, 3]);
    const pattern = /^(Full-Pentest-Report-Tech-Details|Executive Summary Report|Letter of Attestation) \d{4}-\d{2}-\d{2} \d{2}-\d{2}-\d{2} version 1\.2\.pdf$/;
    for (const f of [...calls.uploads.map((u) => u.filename), ...calls.artifacts.map((a) => a.filename)]) {
      assert.match(f, pattern);
    }
    eq(calls.uploads.every((u) => u.folderId === 'FOLDER_CLIENT_MONTH' && u.overwrite === false), true);
    eq(calls.artifacts.every((a) => a.c === '12' && a.r === '34'), true);
  });

  await test('posts nothing to Slack and sends no email', async () => {
    reset();
    // A failing upload is exactly when a release would reply in Slack.
    api.uploadReportArtifact = async () => { throw new Error('Plextrac down'); };
    const { problems } = await quiet(async () => runReexport(await prepareReexport({ clientId: 12, reportId: 34 })));
    eq(problems.length, 3);
    eq(calls.slack, []);
    eq(calls.emails, []);
  });

  await test('the Plextrac artifact says it was a manual re-export', async () => {
    reset();
    await quiet(async () => runReexport(await prepareReexport({ clientId: 12, reportId: 34 })));
    eq(calls.artifacts.map((a) => a.description).sort(), [
      'Executive Summary Report - generated automatically on manual re-export (version 1.2)',
      'Full Report - generated automatically on manual re-export (version 1.2)',
      'Letter of Attestation - generated automatically on manual re-export (version 1.2)',
    ]);
  });

  await test('drive: false uploads to Plextrac only', async () => {
    reset();
    const { summary } = await quiet(async () => runReexport(await prepareReexport({ clientId: 12, reportId: 34 }), { drive: false }));
    eq(calls.resolveFolder, []);
    eq(calls.uploads, []);
    eq(summary.plextrac_artifacts, 3);
  });

  console.log(`\n${passed + failed} tests: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
})();
