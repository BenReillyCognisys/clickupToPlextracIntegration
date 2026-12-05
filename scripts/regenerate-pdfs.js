// Usage: node scripts/regenerate-pdfs.js <Plextrac report URL> [options]
//        node scripts/regenerate-pdfs.js <clientId> <reportId> [options]
//
// Replaces a report's client PDFs: makes the full report, executive summary and
// letter of attestation again from Plextrac's live data, attaches them to the report's
// Artifacts tab (and files them in Drive), then deletes every artifact that was on the
// report before.
//
//   node scripts/regenerate-pdfs.js https://cognisys.plextrac.com/client/84719/report/497715923
//
// The order is deliberate: the old artifacts are only deleted once the new PDFs are on
// the report, so a failed render never leaves it empty. If a document can't be made, or
// the release check holds it (pipeline/release-qa - it then goes to Drive and Slack with
// buttons, not to Plextrac), the old copy of THAT document is kept and everything else
// is still replaced. Drive keeps the earlier files either way.
//
// The documents are made exactly as a release makes them (pipeline/report-reexport.js),
// including the release check, which uses the Anthropic API key (~20-40p). Filenames
// carry the report's Version field when it has one. No release announcement, no email.
//
// Options:
//   --yes           don't ask before deleting the old artifacts
//   --no-drive      attach to Plextrac only, don't file in Drive
//   --version <v>   name the files with this version instead of the report's Version
require('dotenv').config({ quiet: true });
const readline = require('readline');
const api = require('../lib/plextrac-api');
const documentsConfig = require('../config/client-documents');
const { safeFilename } = require('../pipeline/report-export');
const { parseReportRef, prepareReexport, runReexport } = require('../pipeline/report-reexport');

const USAGE = 'Usage: node scripts/regenerate-pdfs.js <Plextrac report URL> | <clientId> <reportId>\n'
  + '         [--yes] [--no-drive] [--version 1.2]';

function fail(message) {
  console.error(`${message}\n\n${USAGE}`);
  process.exit(1);
}

function parseArgs(argv) {
  const args = { positional: [], yes: false, drive: true, version: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--yes' || a === '-y') args.yes = true;
    else if (a === '--no-drive') args.drive = false;
    else if (a === '--version') {
      if (argv[i + 1] === undefined || argv[i + 1].startsWith('--')) fail('--version needs a value');
      args.version = argv[++i];
    } else if (a === '--help' || a === '-h') { console.log(USAGE); process.exit(0); }
    else if (a.startsWith('--')) fail(`Unknown option ${a}`);
    else args.positional.push(a);
  }
  return args;
}

// Which client document an artifact is, from its filename ("Letter of Attestation
// 2026-10-16 18-21-57.pdf" → letter-of-attestation); null for anything else.
const DOCS = documentsConfig.map((d) => ({ key: d.key, name: d.name, prefix: safeFilename(d.filename || d.name, '') }));
function documentOf(filename) {
  const doc = DOCS.find((d) => d.prefix && String(filename || '').startsWith(`${d.prefix} `));
  return doc ? doc.key : null;
}

function confirm(question) {
  if (!process.stdin.isTTY) return Promise.resolve(false);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(question, (answer) => {
    rl.close();
    resolve(/^y(es)?$/i.test(answer.trim()));
  }));
}

const when = (a) => (a.createdAt ? new Date(a.createdAt).toISOString().slice(0, 16).replace('T', ' ') : '');

(async () => {
  const args = parseArgs(process.argv.slice(2));
  const ref = parseReportRef(args.positional);
  if (!ref) fail('Give the report\'s Plextrac URL, or a client id and a report id.');

  const prepared = await prepareReexport({ ...ref, version: args.version, requireVersion: false });
  const before = await api.listReportArtifacts(prepared.clientId, prepared.reportId);

  console.log(`Client:   ${prepared.clientName}`);
  console.log(`Report:   ${prepared.reportName}`);
  console.log(`Version:  ${prepared.version || 'none (the report has no Version field; files are named as a release names them)'}`);
  console.log(`\n${before.length} artifact(s) on the report now - deleted once the new PDFs are attached:`);
  for (const a of before) console.log(`  - ${a.filename}  ${when(a)}`);
  if (!before.length) console.log('  (none)');

  if (before.length && !args.yes) {
    const ok = await confirm('\nRegenerate the PDFs and replace these? [y/N] ');
    if (!ok) {
      console.log(process.stdin.isTTY ? 'Cancelled.' : 'Not interactive: re-run with --yes to go ahead.');
      process.exit(1);
    }
  }

  console.log('\nMaking the documents (full report, executive summary, letter of attestation)...');
  const { summary, problems, held } = await runReexport(prepared, { drive: args.drive });

  // What is new on the report, by document.
  const oldIds = new Set(before.map((a) => a.id));
  const after = await api.listReportArtifacts(prepared.clientId, prepared.reportId);
  const added = after.filter((a) => !oldIds.has(a.id));
  const replaced = new Set(added.map((a) => documentOf(a.filename)).filter(Boolean));
  const everyDocument = DOCS.every((d) => replaced.has(d.key));

  // Delete: everything that was there, if every document was replaced; otherwise only
  // the old copies of the documents that were.
  const toDelete = everyDocument ? before : before.filter((a) => replaced.has(documentOf(a.filename)));
  const kept = before.filter((a) => !toDelete.includes(a));
  const deleteErrors = [];
  for (const a of toDelete) {
    try {
      await api.deleteArtifact(a.id);
    } catch (err) {
      deleteErrors.push(`${a.filename}: ${err.response?.data ? JSON.stringify(err.response.data) : err.message}`);
    }
  }

  console.log(`\nAttached (${added.length}):`);
  for (const a of added) console.log(`  + ${a.filename}`);
  console.log(`Deleted (${toDelete.length - deleteErrors.length}):`);
  for (const a of toDelete) console.log(`  - ${a.filename}`);
  if (kept.length) {
    console.log(`Kept (${kept.length}), because its replacement wasn't attached:`);
    for (const a of kept) console.log(`  = ${a.filename}`);
  }
  if (held?.length) {
    const names = held.map((k) => DOCS.find((d) => d.key === k)?.name || k);
    console.log(`\nHeld by the release check (in Drive and Slack, not on Plextrac): ${names.join(', ')}`);
  }
  if (summary?.drive_files) console.log(`Filed in Drive: ${summary.drive_files}`);

  const all = [...(problems || []), ...deleteErrors.map((e) => `Could not delete ${e}`)];
  if (all.length) {
    console.error(`\n${all.length} problem(s):\n${all.map((p) => `  - ${p}`).join('\n')}`);
    process.exit(1);
  }
  console.log('\nDone.');
  process.exit(0);
})().catch((err) => {
  console.error(err.response?.data ? JSON.stringify(err.response.data) : err.message);
  process.exit(1);
});
