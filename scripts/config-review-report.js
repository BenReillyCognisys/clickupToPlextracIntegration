// Usage: node scripts/config-review-report.js <clientId> <reportId> [options]
//        node scripts/config-review-report.js <Plextrac report URL> [options]
//
// Makes the Configuration Review Report (jinja2-export-templates/cognisys-config-review.j2)
// for a Plextrac report, from its live data, and writes it to disk. Nothing is uploaded.
// See docs/config-review-report.md.
//
// Options:
//   --posture <p>   Overall Security Posture: strong, moderate, requires-attention or
//                   weak. Default: from the finding counts (any Critical = weak, else any
//                   High = requires-attention, else any Medium = moderate, else strong).
//   --date <d>      issue date, YYYY-MM-DD (cover and section 1.1). Default: today.
//   --html          write the rendered HTML instead of a PDF (no WeasyPrint needed)
//   --out <dir>     where to write (default preview/)
require('dotenv').config({ quiet: true });
const fs = require('fs');
const path = require('path');
const { generateConfigReview } = require('../pipeline/client-documents/config-review');
const { POSTURES, parsePosture } = require('../pipeline/client-documents/data');

const USAGE = 'Usage: node scripts/config-review-report.js <clientId> <reportId> | <Plextrac report URL>\n'
  + `         [--posture ${POSTURES.map((p) => p.key).join('|')}] [--date YYYY-MM-DD] [--html] [--out dir]`;

function fail(message) {
  console.error(`${message}\n\n${USAGE}`);
  process.exit(1);
}

function parseArgs(argv) {
  const args = { positional: [], posture: null, date: null, html: false, out: 'preview' };
  const value = (i, flag) => {
    if (argv[i] === undefined || argv[i].startsWith('--')) fail(`${flag} needs a value`);
    return argv[i];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--posture') args.posture = value(++i, a);
    else if (a === '--date') args.date = value(++i, a);
    else if (a === '--html') args.html = true;
    else if (a === '--out') args.out = value(++i, a);
    else if (a === '--help' || a === '-h') { console.log(USAGE); process.exit(0); }
    else if (a.startsWith('--')) fail(`Unknown option ${a}`);
    else args.positional.push(a);
  }
  return args;
}

// "<clientId> <reportId>", or one Plextrac URL: .../client/39283/report/277397777
function reportIds(positional) {
  if (positional.length === 1) {
    const m = /\/client\/(\d+)\/report\/(\d+)/.exec(positional[0]);
    if (m) return [m[1], m[2]];
  }
  if (positional.length === 2 && positional.every((p) => /^\d+$/.test(p))) return positional;
  return fail('Give a client id and a report id, or the report\'s Plextrac URL.');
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
  const [clientId, reportId] = reportIds(args.positional);
  if (args.posture && !parsePosture(args.posture)) {
    fail(`--posture "${args.posture}" is not one of: ${POSTURES.map((p) => p.key).join(', ')}`);
  }

  const r = await generateConfigReview({
    clientId, reportId, exportedAt: issueDate(args.date), posture: args.posture,
    output: args.html ? 'html' : 'pdf',
  });

  const s = r.summary;
  console.log(`Client:    ${r.client}`);
  console.log(`Report:    ${r.report}`);
  console.log(`Findings:  ${s.critical.total} Critical, ${s.high.total} High, ${s.medium.total} Medium, `
    + `${s.low.total} Low, ${s.informational.total} Informational`);
  for (const title of r.dropped || []) console.log(`Left out:  "${title}" (a good-practice note, not a finding)`);
  console.log(`Posture:   ${r.posture.label} (${r.posture.source === 'set' ? 'set with --posture' : 'from the finding counts'})`);

  if (!r.ok) {
    console.error(`\nFAILED: ${r.error}`);
    process.exit(1);
  }
  if (r.warnings?.length) console.log(`\nRenderer warnings:\n  ${r.warnings.join('\n  ')}`);
  fs.mkdirSync(args.out, { recursive: true });
  const file = path.join(args.out, r.filename);
  fs.writeFileSync(file, r.buffer);
  console.log(`\nWritten:   ${file}`);
})().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
