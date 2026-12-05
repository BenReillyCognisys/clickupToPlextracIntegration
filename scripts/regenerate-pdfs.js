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
// The documents are dated 7 days after the report's end date (Plextrac's end date, in
// UK time): the date on the covers and the letter's issue date. The filenames, the
// artifact descriptions and the Drive folder keep the real time. If the report has no
// end date, or it can't be read, today's date is used and the output says so loudly;
// a date still in the future is used but flagged too.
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

const DAY = 24 * 60 * 60 * 1000;
const TZ = process.env.GOOGLE_DRIVE_REPORTS_TZ || 'Europe/London';
const longDate = (d) => new Intl.DateTimeFormat('en-GB', { timeZone: TZ, day: 'numeric', month: 'long', year: 'numeric' }).format(d);

// The date the documents carry: 7 days after the report's end date. { date, end } or,
// when it can't be worked out, { date: null, problem }.
function documentDateFor(report) {
  const raw = report?.end_date;
  if (raw === null || raw === undefined || String(raw).trim() === '') {
    return { date: null, problem: 'the report has no end date in Plextrac' };
  }
  const end = new Date(/^\d+$/.test(String(raw).trim()) ? Number(raw) : raw);
  if (Number.isNaN(end.getTime())) return { date: null, problem: `the report's end date ("${raw}") can't be read` };
  return { date: new Date(end.getTime() + 7 * DAY), end };
}

// A warning that can't be missed: yellow and boxed on a terminal, boxed in a log.
function shout(lines) {
  const width = Math.max(...lines.map((l) => l.length)) + 4;
  const bar = '!'.repeat(width);
  const body = [bar, ...lines.map((l) => `! ${l.padEnd(width - 4)} !`), bar].join('\n');
  console.log(process.stdout.isTTY ? `\x1b[1;33m${body}\x1b[0m` : body);
}

const when = (a) => (a.createdAt ? new Date(a.createdAt).toISOString().slice(0, 16).replace('T', ' ') : '');

(async () => {
  const args = parseArgs(process.argv.slice(2));
  const ref = parseReportRef(args.positional);
  if (!ref) fail('Give the report\'s Plextrac URL, or a client id and a report id.');

  const prepared = await prepareReexport({ ...ref, version: args.version, requireVersion: false });
  const [before, report] = await Promise.all([
    api.listReportArtifacts(prepared.clientId, prepared.reportId),
    api.getReport(prepared.clientId, prepared.reportId),
  ]);

  // The documents' date: end date + 7 days, or today (flagged) when there's no end date.
  const dating = documentDateFor(report);
  const warnings = [];
  if (!dating.date) {
    warnings.push(`DATE NOT SET: ${dating.problem}.`, `The documents are dated today (${longDate(new Date())}) instead.`,
      'Set the end date in Plextrac and re-run to date them 7 days after it.');
  } else if (dating.date > new Date()) {
    warnings.push(`DATE IN THE FUTURE: 7 days after the end date is ${longDate(dating.date)}.`,
      'The documents carry that date. Re-run after it if that is not wanted.');
  }

  console.log(`Client:   ${prepared.clientName}`);
  console.log(`Report:   ${prepared.reportName}`);
  console.log(`Version:  ${prepared.version || 'none (the report has no Version field; files are named as a release names them)'}`);
  console.log(`Dated:    ${dating.date ? `${longDate(dating.date)} (end date ${longDate(dating.end)} + 7 days)` : `${longDate(new Date())} (today - see below)`}`);
  if (warnings.length) { console.log(''); shout(warnings); }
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
  const { summary, problems, held } = await runReexport(prepared, { drive: args.drive, documentDate: dating.date });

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

  if (warnings.length) { console.log(''); shout(warnings); }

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
