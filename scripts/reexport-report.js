// Usage: node scripts/reexport-report.js <Plextrac report URL> [options]
//        node scripts/reexport-report.js <clientId> <reportId> [options]
//
// Re-exports a report's documents as if it had just been released: the full report,
// executive summary and letter of attestation are made from Plextrac's live data,
// filed in Drive (<NNN. Month YYYY>/<Client>/) and uploaded to the report's Artifacts
// tab. The filenames also carry the report's Version field:
//
//   Executive Summary Report 2026-10-16 18-21-57 version 1.2.pdf
//
// Nothing is posted to Slack and no email is drafted or sent. See pipeline/report-reexport.js.
//
// Options:
//   --version <v>   use this version instead of the report's Version field
//   --no-drive      upload to Plextrac only, do not file in Drive
//   --dry-run       make the documents and write them to --out; upload nothing
//   --out <dir>     where --dry-run writes (default preview/)
require('dotenv').config({ quiet: true });
const fs = require('fs');
const path = require('path');
const { parseReportRef, prepareReexport, runReexport } = require('../pipeline/report-reexport');
const clientDocuments = require('../pipeline/client-documents');
const reportExport = require('../pipeline/report-export');

const USAGE = 'Usage: node scripts/reexport-report.js <Plextrac report URL> | <clientId> <reportId>\n'
  + '         [--version 1.2] [--no-drive] [--dry-run] [--out dir]';

function fail(message) {
  console.error(`${message}\n\n${USAGE}`);
  process.exit(1);
}

function parseArgs(argv) {
  const args = { positional: [], version: null, drive: true, dryRun: false, out: 'preview' };
  const value = (i, flag) => {
    if (argv[i] === undefined || argv[i].startsWith('--')) fail(`${flag} needs a value`);
    return argv[i];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--version') args.version = value(++i, a);
    else if (a === '--no-drive') args.drive = false;
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--out') args.out = value(++i, a);
    else if (a === '--help' || a === '-h') { console.log(USAGE); process.exit(0); }
    else if (a.startsWith('--')) fail(`Unknown option ${a}`);
    else args.positional.push(a);
  }
  return args;
}

// --dry-run: the same documents, written to disk instead of uploaded.
async function dryRun(prepared, outDir) {
  const documents = await clientDocuments.generateClientDocuments({
    clientId: prepared.clientId, reportId: prepared.reportId,
    exportedAt: new Date(), version: prepared.version,
  });
  fs.mkdirSync(outDir, { recursive: true });
  let failed = 0;
  for (const d of documents) {
    if (!d.ok) {
      failed++;
      console.error(`  FAILED   ${d.doc.name}: ${d.error}`);
      continue;
    }
    const file = path.join(outDir, d.filename);
    fs.writeFileSync(file, d.buffer);
    console.log(`  Written  ${file} (${reportExport.formatSize(d.buffer.length)})`);
    for (const n of d.notices || []) console.log(`           check: ${n}`);
  }
  return failed;
}

(async () => {
  const args = parseArgs(process.argv.slice(2));
  const ref = parseReportRef(args.positional);
  if (!ref) fail('Give the report\'s Plextrac URL, or a client id and a report id.');

  const prepared = await prepareReexport({ ...ref, version: args.version });
  console.log(`Client:   ${prepared.clientName}`);
  console.log(`Report:   ${prepared.reportName}`);
  console.log(`Version:  ${prepared.version} (${prepared.versionSource === 'set' ? 'set with --version' : 'from the report\'s Version field'})`);
  console.log(`Example:  ${reportExport.documentFilename('Executive Summary Report', { version: prepared.version })}`);

  if (args.dryRun) {
    console.log(`\nDry run: nothing is uploaded.\n`);
    const failed = await dryRun(prepared, args.out);
    process.exit(failed ? 1 : 0);
  }

  const drive = args.drive && reportExport.isConfigured();
  console.log(`Filing:   Plextrac Artifacts${drive
    ? `, Drive (${reportExport.releaseFolderPath({ clientName: prepared.clientName, exportedAt: new Date() })})`
    : args.drive ? ' only (GOOGLE_DRIVE_REPORTS_FOLDER_ID is not set)' : ' only (--no-drive)'}`);
  console.log('');

  const { summary, problems } = await runReexport(prepared, { drive: args.drive });

  console.log(`\nDone in ${summary.took}: ${summary.plextrac_artifacts} uploaded to Plextrac, ${summary.drive_files} filed in Drive.`);
  if (problems.length) {
    console.error(`\n${problems.length} problem(s):\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    process.exit(1);
  }
  process.exit(0);
})().catch((err) => {
  console.error(err.response?.data ? JSON.stringify(err.response.data) : err.message);
  process.exit(1);
});
