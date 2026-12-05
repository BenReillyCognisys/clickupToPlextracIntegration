// The Slack thread a QA run reports into: a summary (with Revert all and a link to
// SFE), then every edit it made with its own Revert button, then what it flagged, its
// Executive Summary suggestions and the edits it decided against.
//
// Buttons are handled by routes/slack-interactions.js (action ids below).

const { emptyFieldsLines } = require('./empty-fields');
const { formatGbp } = require('../../lib/ai-client');
const { htmlToText } = require('../../lib/issue-counts');

const ACTIONS = {
  revertEdit: 'qa_revert_edit',
  forceRevertEdit: 'qa_revert_edit_force',
  revertRun: 'qa_revert_run',
  forceRevertRun: 'qa_revert_run_force',
};

const ROUND_NAMES = { first: 'First-round', second: 'Second-round', adhoc: 'Ad-hoc', 'release-fix': 'Release fix' };
const CATEGORY_NAMES = {
  template_remnant: 'template text', client_name: 'client name', count: 'issue count', consistency: 'consistency',
  typo: 'typo', incomplete_sentence: 'unfinished sentence', wording: 'wording', report_title: 'report title',
  scope: 'scope', duplicate: 'possible duplicate', dates: 'dates', other: 'other',
};

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const plain = (html, n = 280) => {
  const t = htmlToText(String(html ?? '').replace(/⟦IMG:\d+⟧/g, '[screenshot]')).replace(/\n/g, ' ');
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

function sfeRunUrl(runId) {
  const base = process.env.SFE_QA_EDITS_URL
    || (process.env.SECURE_PORTAL_URL ? `${process.env.SECURE_PORTAL_URL.replace(/\/$/, '')}/dashboard/qa-edits` : null);
  return base ? `${base}/${runId}` : null;
}

// Splits lines into section blocks under Slack's 3,000-character limit.
function sections(lines) {
  const out = [];
  let cur = '';
  for (const line of lines) {
    if ((cur + line).length > 2900) { out.push(cur); cur = ''; }
    cur += `${line}\n`;
  }
  if (cur.trim()) out.push(cur);
  return out.map((text) => ({ type: 'section', text: { type: 'mrkdwn', text } }));
}

function editLine(e) {
  const where = e.target?.label ? `*${esc(e.target.label)}*` : '';
  return `${where} · _${CATEGORY_NAMES[e.category] || e.category}_\n~${esc(plain(e.before))}~ → ${esc(plain(e.after))}\n_${esc(plain(e.reason, 200))}_`;
}

/**
 * The run's messages, in order: [{ text, blocks }]. The first is the summary.
 * @param {object} result   pipeline/qa-review/run.js result
 * @param {object} [opts]
 * @param {string|null} [opts.submitter]  Slack mention for the empty-field notice
 */
function buildRunMessages(result, { submitter = null } = {}) {
  const { run } = result;
  const applied = result.edits.filter((e) => e.status === 'applied');
  const proposed = result.edits.filter((e) => e.status === 'proposed');
  const rejected = result.edits.filter((e) => e.status === 'rejected' || e.status === 'skipped');
  const sfe = sfeRunUrl(run.run_id);
  const check = run.mode === 'check';

  const head = [
    `*AI QA — ${ROUND_NAMES[run.round] || run.round}${check ? ' (check only, nothing changed in Plextrac)' : ''}* · <${run.report_url}|open report>`,
    check
      ? `${proposed.length} edit(s) it would make · ${result.flags.length} flagged · ${result.emptyFields.length} empty custom field(s)`
      : `${applied.length} edit(s) made · ${result.flags.length} flagged · ${result.emptyFields.length} empty custom field(s)`,
    `Cost ${formatGbp(run.cost?.gbp)}${run.backup?.url ? ` · <${run.backup.url}|backup taken before editing>` : ''}${run.status !== 'done' ? ` · *${run.status.replace('_', ' ')}*` : ''}`,
  ];
  for (const n of result.notes) head.push(`:warning: ${esc(n)}`);
  if (result.emptyFields.length) head.push('', ...emptyFieldsLines(result.emptyFields, submitter));

  const summaryBlocks = [...sections(head)];
  const buttons = [];
  if (applied.length) {
    buttons.push({
      type: 'button', action_id: ACTIONS.revertRun, value: run.run_id, style: 'danger', text: { type: 'plain_text', text: 'Revert all' },
      confirm: {
        title: { type: 'plain_text', text: 'Revert every QA edit?' },
        text: { type: 'mrkdwn', text: `This puts the ${applied.length} edit(s) this run made back as they were.` },
        confirm: { type: 'plain_text', text: 'Revert all' }, deny: { type: 'plain_text', text: 'Cancel' },
      },
    });
  }
  if (sfe) buttons.push({ type: 'button', action_id: 'qa_open_sfe', url: sfe, text: { type: 'plain_text', text: 'Open in SFE' } });
  if (buttons.length) summaryBlocks.push({ type: 'actions', elements: buttons });
  const messages = [{ text: head[0].replace(/[*_]/g, ''), blocks: summaryBlocks }];

  // Edits made, each with its own Revert button (40 per message: Slack allows 50 blocks).
  const listed = check ? proposed : applied;
  for (let i = 0; i < listed.length; i += 40) {
    const blocks = [];
    if (i === 0) blocks.push({ type: 'section', text: { type: 'mrkdwn', text: check ? '*Edits it would make:*' : '*Edits made:*' } });
    for (const e of listed.slice(i, i + 40)) {
      const block = { type: 'section', text: { type: 'mrkdwn', text: editLine(e).slice(0, 2990) } };
      if (!check) block.accessory = { type: 'button', action_id: ACTIONS.revertEdit, value: e.edit_id, text: { type: 'plain_text', text: 'Revert' } };
      blocks.push(block);
    }
    messages.push({ text: check ? 'Edits it would make' : 'Edits made', blocks });
  }

  if (result.flags.length) {
    const lines = ['*Flagged for the author:*'];
    for (const f of result.flags) {
      lines.push(`• ${f.target_label ? `*${esc(f.target_label)}* · ` : ''}_${CATEGORY_NAMES[f.category] || f.category}_: ${esc(f.issue)}${f.quote ? `\n    “${esc(plain(f.quote, 200))}”` : ''}`);
    }
    messages.push({ text: 'Flagged for the author', blocks: sections(lines).slice(0, 45) });
  }
  if (result.suggestions.length) {
    const lines = ['*Plain-English suggestions for the Executive Summary (not applied):*'];
    for (const s of result.suggestions) lines.push(`• “${esc(plain(s.before, 150))}” → “${esc(plain(s.after, 150))}”`);
    messages.push({ text: 'Suggestions', blocks: sections(lines).slice(0, 45) });
  }
  if (rejected.length) {
    const lines = [`*Edits considered but not made (${rejected.length}):*`];
    for (const e of rejected.slice(0, 15)) lines.push(`• ${e.target?.label ? `${esc(e.target.label)}: ` : ''}“${esc(plain(e.before, 80))}” → “${esc(plain(e.after, 80))}” — ${esc(e.rejected_reason)}`);
    if (rejected.length > 15) lines.push(`…and ${rejected.length - 15} more${sfe ? ` in <${sfe}|SFE>` : ''}.`);
    messages.push({ text: 'Edits not made', blocks: sections(lines).slice(0, 45) });
  }
  if (!listed.length && !result.flags.length && !result.emptyFields.length && run.status === 'done') {
    messages[0].blocks.splice(1, 0, { type: 'section', text: { type: 'mrkdwn', text: ':white_check_mark: Nothing to change or flag.' } });
  }
  return messages;
}

/** Posts the run's messages into a thread. Returns the summary message's ts. */
async function postRunToThread(slack, { channel, threadTs, result, submitter }) {
  const messages = buildRunMessages(result, { submitter });
  let first = null;
  for (const m of messages) {
    const ts = await slack.postBlocks(channel, { ...m, threadTs });
    if (!first) first = ts;
  }
  return first;
}

module.exports = { buildRunMessages, postRunToThread, ACTIONS, sfeRunUrl, plain, esc, CATEGORY_NAMES };
