// Slack interactivity: the buttons on AI QA and release-check messages.
//
//   qa_revert_edit / _force        revert one QA edit (pipeline/qa-review/revert)
//   qa_revert_run / _force         revert every edit of a run
//   rel_recheck                    re-render the held documents, check, publish
//   rel_publish_anyway             publish a held document as it is (override list)
//   rel_approve_clean              approve a clean-result letter (override list)
//   rel_apply_fix                  make the check's correction, re-render, publish
//
// Who may press them: anyone whose Slack email belongs to a Plextrac user
// (lib/slack-actor); the two release overrides only Ben, Punit and Alice. Every action
// is logged and posted in the message's thread. A revert that would overwrite a
// person's later change is refused, and the presser is shown the field before QA,
// after QA and now, with a Force button.
//
// Slack wants a 200 within 3 seconds, so the request is acknowledged first and the
// work done after; anything only the presser needs to see goes to the response_url.
//
// Mount with a raw urlencoded body (signature verification), before express.json():
//   Slack app → Interactivity & Shortcuts → Request URL: https://<host>/slack/interactions

const querystring = require('querystring');
const log = require('../lib/logger');
const slack = require('../lib/slack');
const { verifySlackSignature } = require('./slack-command');
const { resolveSlackActor } = require('../lib/slack-actor');
const revert = require('../pipeline/qa-review/revert');
const release = require('../pipeline/release-qa/release');
const { ACTIONS: QA } = require('../pipeline/qa-review/slack-report');
const { defaultStore } = require('../lib/qa-run-store');

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const clip = (s, n) => (String(s ?? '').length > n ? `${String(s).slice(0, n - 1)}…` : String(s ?? ''));
const toText = (html) => String(html ?? '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();

async function tellPresser(responseUrl, text, blocks) {
  if (!responseUrl) return;
  try {
    await slack.postToResponseUrl(responseUrl, { response_type: 'ephemeral', replace_original: false, text, ...(blocks ? { blocks } : {}) });
  } catch (err) {
    log.warn('Could not reply to the Slack user who pressed a button', { reason: err.message });
  }
}

async function postInThread(payload, text) {
  const channel = payload.channel?.id;
  const ts = payload.message?.thread_ts || payload.message?.ts;
  if (!channel || !ts) return;
  try { await slack.postReply(channel, ts, text); } catch (err) { log.warn('Could not post a QA action in its thread', { reason: err.message }); }
}

// Marks the pressed Revert button's line as reverted in the original message.
async function markReverted(payload, editId, who) {
  const blocks = payload.message?.blocks;
  if (!Array.isArray(blocks) || !payload.channel?.id || !payload.message?.ts) return;
  let changed = false;
  const next = blocks.map((b) => {
    if (b.accessory?.action_id?.startsWith('qa_revert_edit') && b.accessory.value === editId) {
      changed = true;
      const { accessory, ...rest } = b;
      return { ...rest, text: { ...b.text, text: `${clip(b.text?.text, 2800)}\n_↩︎ reverted by ${esc(who)}_` } };
    }
    return b;
  });
  if (changed) {
    await slack.updateBlocks(payload.channel.id, payload.message.ts, { text: payload.message.text || 'AI QA', blocks: next })
      .catch((err) => log.warn('Could not update the QA message after a revert', { reason: err.message }));
  }
}

function conflictBlocks({ title, conflicts, actionId, value }) {
  const lines = [title];
  for (const c of conflicts.slice(0, 5)) {
    if (c.target_label) lines.push(`*${esc(c.target_label)}*`);
    lines.push(`• Before QA: _${esc(clip(toText(c.before_qa), 400))}_`, `• After QA: _${esc(clip(toText(c.after_qa), 400))}_`, `• Now: _${esc(clip(toText(c.current), 400))}_`);
  }
  if (conflicts.length > 5) lines.push(`…and ${conflicts.length - 5} more`);
  return [
    { type: 'section', text: { type: 'mrkdwn', text: clip(lines.join('\n'), 2900) } },
    {
      type: 'actions',
      elements: [{
        type: 'button', style: 'danger', action_id: actionId, value, text: { type: 'plain_text', text: 'Force revert' },
        confirm: {
          title: { type: 'plain_text', text: 'Overwrite the later change?' },
          text: { type: 'mrkdwn', text: 'The field goes back to how it was before QA, and the change made since is lost (it is in the backup).' },
          confirm: { type: 'plain_text', text: 'Force revert' }, deny: { type: 'plain_text', text: 'Cancel' },
        },
      }],
    },
  ];
}

async function handleAction(payload, action, actor, { store }) {
  const who = actor.name;
  const id = action.action_id;
  const responseUrl = payload.response_url;

  if (id === QA.revertEdit || id === QA.forceRevertEdit) {
    const force = id === QA.forceRevertEdit;
    const edit = await store.getEdit(action.value);
    const r = await revert.revertEdit(action.value, { force, actor: actorRecord(actor), store });
    if (r.status === 'conflict') {
      return tellPresser(responseUrl, 'Someone has changed this field since QA edited it', conflictBlocks({
        title: ':warning: *Not reverted* — someone has changed this field since QA edited it, so reverting would undo their change.',
        conflicts: [{ target_label: edit?.target?.label, ...r.conflict }], actionId: QA.forceRevertEdit, value: action.value,
      }));
    }
    if (!r.ok) return tellPresser(responseUrl, `:x: Not reverted: ${r.error}`);
    if (r.already) return tellPresser(responseUrl, 'That edit was already reverted.');
    await markReverted(payload, action.value, who);
    return postInThread(payload, `:leftwards_arrow_with_hook: ${esc(who)} reverted the QA edit in *${esc(edit?.target?.label || 'a field')}*${force ? ' (forced, over a later change)' : ''}: “${esc(clip(edit?.after, 120))}” → “${esc(clip(edit?.before, 120))}”`);
  }

  if (id === QA.revertRun || id === QA.forceRevertRun) {
    const force = id === QA.forceRevertRun;
    const r = await revert.revertRun(action.value, { force, actor: actorRecord(actor), store });
    if (r.conflicts?.length) {
      await tellPresser(responseUrl, 'Some fields were not reverted', conflictBlocks({
        title: `:warning: ${r.reverted} field(s) reverted, but ${r.conflicts.length} were not — someone has changed them since QA did:`,
        conflicts: r.conflicts, actionId: QA.forceRevertRun, value: action.value,
      }));
    }
    if (r.errors?.length) await tellPresser(responseUrl, `:x: ${r.errors.map((e) => esc(e.error || e)).join('\n')}`);
    if (r.reverted) await postInThread(payload, `:leftwards_arrow_with_hook: ${esc(who)} reverted all QA edits of this run${force ? ' (forced)' : ''}: ${r.reverted} field(s) put back as they were.`);
    return null;
  }

  // Release-check buttons. Their outcome is posted in the release thread by
  // pipeline/release-qa/release.js; only refusals go to the presser.
  const RELEASE = release.ACTIONS;
  if ([RELEASE.recheck, RELEASE.publishAnyway, RELEASE.approveClean, RELEASE.applyFix].includes(id)) {
    let v;
    try { v = JSON.parse(action.value); } catch { return tellPresser(responseUrl, ':x: That button is broken (bad value).'); }
    await postInThread(payload, `:hourglass_flowing_sand: ${esc(who)} pressed *${esc(action.text?.text || id)}* — working on it…`);
    let r;
    if (id === RELEASE.recheck) r = await release.recheckHold(v.h, { actor, store });
    else if (id === RELEASE.publishAnyway) r = await release.publishAnyway(v.h, v.k, { actor, store });
    else if (id === RELEASE.approveClean) r = await release.approveCleanResult(v.h, { actor, store });
    else r = await release.applyFix(v.h, v.k, v.i, { actor, store });
    if (!r.ok) {
      await postInThread(payload, `:x: ${esc(r.error)}`);
    }
    return null;
  }

  if (id === 'qa_open_sfe') return null; // a link button: Slack opens it
  log.warn('Unknown Slack action', { action_id: id });
  return null;
}

const actorRecord = (actor) => ({ name: actor.name, email: actor.email, slack_id: actor.slack_id, plextrac_cuid: actor.plextrac?.cuid || null });

async function process_(payload, { store = defaultStore() } = {}) {
  const action = payload.actions?.[0];
  if (!action || action.action_id === 'qa_open_sfe') return;
  const actor = await resolveSlackActor(payload.user?.id);
  if (!actor?.plextrac) {
    log.info('QA button refused — Slack user is not a Plextrac user', { slack_user: payload.user?.id, action: action.action_id });
    await tellPresser(payload.response_url, ':lock: Only people with a Plextrac account can use these buttons (your Slack email must match your Plextrac email).');
    return;
  }
  log.info('QA button pressed', { action: action.action_id, value: clip(action.value, 120), by: actor.email });
  try {
    await handleAction(payload, action, actor, { store });
  } catch (err) {
    log.error('QA button action failed', { action: action.action_id, reason: err.message });
    await tellPresser(payload.response_url, `:x: That didn't work: ${esc(err.message)}`);
  }
}

function handler(req, res) {
  const secret = process.env.SLACK_SIGNING_SECRET;
  if (!secret) {
    log.error('SLACK_SIGNING_SECRET is not set — cannot verify Slack interactions', {});
    return res.status(500).end();
  }
  const rawBody = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
  if (!verifySlackSignature(secret, req.headers['x-slack-request-timestamp'], rawBody, req.headers['x-slack-signature'])) {
    log.warn('Slack interaction rejected — invalid signature', {});
    return res.status(401).end();
  }
  let payload;
  try {
    payload = JSON.parse(String(querystring.parse(rawBody).payload || ''));
  } catch {
    return res.status(400).end();
  }
  res.status(200).end();
  if (payload.type !== 'block_actions') return undefined;
  handler.process(payload).catch((err) => log.error('Slack interaction failed', { reason: err.message }));
  return undefined;
}

handler.process = process_;
module.exports = handler;
module.exports.handleAction = handleAction;
