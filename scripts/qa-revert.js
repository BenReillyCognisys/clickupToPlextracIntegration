// Usage: node scripts/qa-revert.js list <reportId>          the report's QA runs and edits
//        node scripts/qa-revert.js edit <editId> [--force]   revert one QA edit
//        node scripts/qa-revert.js run <runId> [--force]     revert every edit of a run
//
// The same reverts as the Slack buttons and the SFE QA Edits page
// (pipeline/qa-review/revert.js). A revert is refused when the field has been changed
// since QA edited it, showing before QA / after QA / now; --force overwrites the later
// change (the full report is in the .ptrac backup taken before QA edited it).
require('dotenv').config({ quiet: true });
const { revertEdit, revertRun } = require('../pipeline/qa-review/revert');
const { defaultStore } = require('../lib/qa-run-store');

const USAGE = 'Usage: node scripts/qa-revert.js list <reportId> | edit <editId> [--force] | run <runId> [--force]';
const strip = (html) => String(html ?? '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
const actor = { name: `CLI (${process.env.USERNAME || process.env.USER || 'unknown'})`, email: null, via: 'cli' };

(async () => {
  const [cmd, id, ...rest] = process.argv.slice(2);
  const force = rest.includes('--force');
  const store = defaultStore();
  if (!cmd || !id) { console.error(USAGE); process.exit(1); }

  if (cmd === 'list') {
    const runs = await store.listRuns({ reportId: id, limit: 50 });
    if (!runs.length) console.log('No QA runs for that report.');
    for (const run of runs) {
      console.log(`\n${run.run_id}  ${new Date(run.started_at).toISOString()}  ${run.round}/${run.mode}  ${run.status}  £${(run.cost?.gbp || 0).toFixed(2)}${run.backup?.url ? `  backup ${run.backup.url}` : ''}`);
      for (const e of await store.editsForRun(run.run_id)) {
        if (!['applied', 'reverted'].includes(e.status)) continue;
        console.log(`  ${e.edit_id}  [${e.status}]  ${e.target?.label}: "${strip(e.before).slice(0, 80)}" → "${strip(e.after).slice(0, 80)}"`);
      }
    }
  } else if (cmd === 'edit') {
    const r = await revertEdit(id, { force, actor, store });
    if (r.status === 'conflict') {
      console.log('NOT reverted: the field has changed since QA edited it.\n');
      console.log(`Before QA: ${strip(r.conflict.before_qa)}\n\nAfter QA:  ${strip(r.conflict.after_qa)}\n\nNow:       ${strip(r.conflict.current)}\n`);
      console.log('Re-run with --force to put the field back as it was before QA anyway.');
      process.exitCode = 2;
    } else if (!r.ok) {
      console.error(`Not reverted: ${r.error}`); process.exitCode = 1;
    } else console.log(r.already ? 'Already reverted.' : 'Reverted.');
  } else if (cmd === 'run') {
    const r = await revertRun(id, { force, actor, store });
    console.log(`${r.reverted} field(s) reverted.`);
    for (const c of r.conflicts || []) console.log(`  conflict: ${c.target_label} has changed since QA (use --force)`);
    for (const e of r.errors || []) console.log(`  error: ${e.error || e}`);
    if (r.conflicts?.length || r.errors?.length) process.exitCode = 2;
  } else { console.error(USAGE); process.exit(1); }
  process.exit();
})().catch((err) => { console.error(err.message); process.exit(1); });
