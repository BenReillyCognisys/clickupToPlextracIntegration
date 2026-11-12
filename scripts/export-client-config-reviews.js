// Usage: node scripts/export-client-config-reviews.js <clientId> [options]
//        node scripts/export-client-config-reviews.js <Plextrac client URL> [options]
//
// Makes the Configuration Review Report (jinja2-export-templates/cognisys-config-review.j2)
// for EVERY Published report on a Plextrac client, from live data, and writes them to
// disk. Reports that are not Published (Draft, in QA, Approved, ...) are skipped.
// Nothing is uploaded. One report failing doesn't stop the others; the script exits 1
// if any failed. See docs/config-review-report.md.
//
// Each report's Overall Security Posture comes from its own finding counts.
//
// Options:
//   --date <d>      issue date, YYYY-MM-DD, for every report. Default: today.
//   --html          write the rendered HTML instead of PDFs (no WeasyPrint needed)
//   --out <dir>     where to write (default preview/<client name>/)
//   --list          only list the client's reports and which would be exported
require('dotenv').config({ quiet: true });
const fs = require('fs');
const path = require('path');
const { clientReports, exportClientConfigReviews } = require('../pipeline/client-documents/config-review');
const { safeFilename } = require('../pipeline/report-export');

const USAGE = 'Usage: node scripts/export-client-config-reviews.js <clientId> | <Plextrac client URL>\n'
  + '         [--date YYYY-MM-DD] [--html] [--out dir] [--list]';

function fail(message) {
  console.error(`${message}\n\n${USAGE}`);
  process.exit(1);
}

function parseArgs(argv) {
  const args = { positional: [], date: null, html: false, out: null, list: false };
  const value = (i, flag) => {
    if (argv[i] === undefined || argv[i].startsWith('--')) fail(`${flag} needs a value`);
    return argv[i];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--date') args.date = value(++i, a);
    else if (a === '--html') args.html = true;
    else if (a === '--out') args.out = value(++i, a);
    else if (a === '--list') args.list = true;
    else if (a === '--help' || a === '-h') { console.log(USAGE); process.exit(0); }
    else if (a.startsWith('--')) fail(`Unknown option ${a}`);
    else args.positional.push(a);
  }
  return args;
}

// "<clientId>", or a Plextrac URL with /client/<id> in it (a report URL works too).
function clientIdOf(positional) {
  if (positional.length !== 1) return fail('Give one client id, or the client\'s Plextrac URL.');
  if (/^\d+$/.test(positional[0])) return positional[0];
  const m = /\/client\/(\d+)/.exec(positional[0]);
  return m ? m[1] : fail(`"${positional[0]}" is not a client id or a Plextrac client URL.`);
}

// YYYY-MM-DD as midday UTC, which is the same calendar day in UK time all year round.
function issueDate(value) {
  if (!value) return new Date();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const date = m && new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], 12));
  if (!date || date.getUTCMonth() !== +m[2] - 1) fail(`--date "${value}" is not a date in the form YYYY-MM-DD`);
  return date;
}

(async () => {
  const args = parseArgs(process.argv.slice(2));
  const clientId = clientIdOf(args.positional);
  const exportedAt = issueDate(args.date);

  if (args.list) {
    const { client, reports } = await clientReports(clientId);
    console.log(`Client:  ${client} (${clientId})\n`);
    for (const r of reports) console.log(`  ${r.published ? 'export' : 'skip  '}  ${r.reportId}  [${r.status || 'no status'}]  ${r.name}`);
    console.log(`\n${reports.filter((r) => r.published).length} of ${reports.length} reports are Published.`);
    return;
  }

  let outDir = args.out;
  const written = new Set();
  let failed = 0;

  const { client, reports, made } = await exportClientConfigReviews({
    clientId, exportedAt, output: args.html ? 'html' : 'pdf',
    onReport: (r) => {
      console.log(`\n${r.name} (${r.reportId})`);
      if (!r.ok) {
        failed++;
        console.error(`  FAILED:    ${r.error}`);
        return;
      }
      const s = r.summary;
      console.log(`  Findings:  ${s.critical.total} Critical, ${s.high.total} High, ${s.medium.total} Medium, `
        + `${s.low.total} Low, ${s.informational.total} Informational`);
      for (const title of r.dropped || []) console.log(`  Left out:  "${title}" (a good-practice note, not a finding)`);
      console.log(`  Posture:   ${r.posture.label}`);
      if (r.warnings?.length) console.log(`  Renderer warnings:\n    ${r.warnings.join('\n    ')}`);
      outDir = outDir || path.join('preview', safeFilename(r.client || `client ${clientId}`, `client ${clientId}`));
      fs.mkdirSync(outDir, { recursive: true });
      // Two reports with the same Name would share a filename: keep both.
      let filename = r.filename;
      if (written.has(filename.toLowerCase())) filename = filename.replace(/(\.\w+)$/, ` (${r.reportId})$1`);
      written.add(filename.toLowerCase());
      const file = path.join(outDir, filename);
      fs.writeFileSync(file, r.buffer);
      console.log(`  Written:   ${file}`);
    },
  });

  const skipped = reports.filter((r) => !r.published);
  console.log(`\nClient:    ${client} (${clientId})`);
  console.log(`Reports:   ${reports.length} on the client, ${made.length} Published, ${skipped.length} skipped (not Published)`);
  console.log(`Exported:  ${made.length - failed}${failed ? `, ${failed} FAILED` : ''}`);
  if (!made.length) console.log('Nothing to export: the client has no Published reports.');
  if (failed) process.exit(1);
})().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
