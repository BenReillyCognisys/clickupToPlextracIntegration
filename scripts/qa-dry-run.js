// Usage: node scripts/qa-dry-run.js <Plextrac report URL | clientId:reportId> [...] [options]
//
// Runs the AI QA (check mode) and the release check on real reports WITHOUT changing
// anything: no Plextrac edits, no uploads, no Drive files, no Slack posts — every such
// call is blocked in this process (pipeline/qa-review/dry-run.js readOnly). The three
// documents are made locally. Writes, per report, to <out>/<client - report>/:
//   the PDFs, dry-run.json (every edit it would make, flags, verdicts, cost)
// and <out>/summary.md across all of them.
//
// Options:
//   --out <dir>     where to write (default preview/qa-dry-run)
//   --no-release    the AI QA only, no documents or release check
//   --no-qa         the documents and release check only
//
// Spends Claude API credit (about 50p–£1 a report).
require('dotenv').config({ quiet: true });
const fs = require('fs');
const path = require('path');
const { dryRunReport, readOnly } = require('../pipeline/qa-review/dry-run');
const { parseReportLink } = require('../lib/slack-actor');

readOnly();

function parseArgs(argv) {
  const args = { reports: [], out: path.join('preview', 'qa-dry-run'), release: true, qa: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out') args.out = argv[++i];
    else if (a === '--no-release') args.release = false;
    else if (a === '--no-qa') args.qa = false;
    else {
      const link = parseReportLink(a) || (/^(\d+):(\d+)$/.exec(a) && { clientId: a.split(':')[0], reportId: a.split(':')[1] });
      if (!link) { console.error(`Not a report: ${a}`); process.exit(1); }
      args.reports.push(link);
    }
  }
  if (!args.reports.length) { console.error('Usage: node scripts/qa-dry-run.js <report URL | clientId:reportId> [...] [--out dir] [--no-release] [--no-qa]'); process.exit(1); }
  return args;
}

const strip = (html) => String(html ?? '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function section(out) {
  const lines = [];
  const q = out.qa;
  lines.push(`## ${q ? `${q.clientName} — ${q.report.name}` : 'Report'}`, '');
  if (q) {
    const proposed = q.edits.filter((e) => e.status === 'proposed');
    const rejected = q.edits.filter((e) => e.status === 'rejected');
    lines.push(`**AI QA** — ${proposed.length} edit(s) it would make, ${rejected.length} rejected by the guards/verifier, ${q.flags.length} flag(s), ${q.suggestions.length} suggestion(s), ${q.emptyFields.length} empty custom field(s). Cost £${(q.run.cost?.gbp || 0).toFixed(2)}. Findings: ${JSON.stringify(q.counts)}.`, '');
    for (const e of proposed) lines.push(`- *${e.category}* in **${e.target?.label}**: “${clip(strip(e.before), 160)}” → “${clip(strip(e.after), 160)}” — ${e.reason}`);
    if (rejected.length) {
      lines.push('', '<details><summary>Rejected</summary>', '');
      for (const e of rejected) lines.push(`- *${e.category}* in **${e.target?.label}**: “${clip(strip(e.before), 100)}” → “${clip(strip(e.after), 100)}” — rejected: ${e.rejected_reason}`);
      lines.push('', '</details>');
    }
    if (q.flags.length) {
      lines.push('', 'Flags:');
      for (const f of q.flags) lines.push(`- **${f.target_label || ''}** (${f.category}): ${f.issue}${f.quote ? ` — “${clip(strip(f.quote), 120)}”` : ''}`);
    }
    for (const n of q.notes) lines.push(`- Note: ${n}`);
    lines.push('');
  }
  if (out.release) {
    lines.push(`**Release check** — cost £${(out.release.cost?.gbp || 0).toFixed(2)}`, '');
    for (const [key, v] of out.release.verdicts) {
      lines.push(`- ${key}: ${v.pass ? 'PASS' : '**HELD**'}`);
      for (const b of v.blockers) lines.push(`  - blocker: ${b.message}${b.quote ? ` — “${clip(b.quote, 120)}”` : ''}`);
      for (const w of v.warnings) lines.push(`  - note: ${w.message}`);
      for (const f of v.fixes) lines.push(`  - fix offered in ${f.target.label}: “${clip(f.before, 100)}” → “${clip(f.after, 100)}”`);
    }
    for (const n of out.release.notes) lines.push(`- Note: ${n}`);
  }
  for (const d of out.documents.filter((x) => !x.ok)) lines.push(`- ${d.key} could not be made: ${d.error}`);
  lines.push('', `Total £${out.costGbp.toFixed(2)} · files in \`${out.folder}\``, '');
  return lines.join('\n');
}

(async () => {
  const args = parseArgs(process.argv.slice(2));
  fs.mkdirSync(args.out, { recursive: true });
  const parts = [`# AI QA dry run — ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`, '', 'Read-only: nothing was changed or uploaded.', ''];
  let total = 0;
  for (const r of args.reports) {
    console.log(`→ ${r.clientId}/${r.reportId}`);
    try {
      const out = await dryRunReport({ ...r, outDir: args.out, release: args.release, qa: args.qa });
      total += out.costGbp;
      parts.push(section(out));
      console.log(`  done, £${out.costGbp.toFixed(2)} → ${out.folder}`);
    } catch (err) {
      console.error(`  FAILED: ${err.stack || err.message}`);
      parts.push(`## ${r.clientId}/${r.reportId}`, '', `Failed: ${err.message}`, '');
    }
    fs.writeFileSync(path.join(args.out, 'summary.md'), `${parts.join('\n')}\n\n**Total cost £${total.toFixed(2)}**\n`);
  }
  console.log(`Total £${total.toFixed(2)} — summary in ${path.join(args.out, 'summary.md')}`);
})();
