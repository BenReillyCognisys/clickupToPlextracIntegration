// Slack slash-command endpoint backing /reportqueue, /reportqueueall, /report-kpis
// and /qa-logs.
//
// All share one Request URL (POST /slack/commands) and are told apart by the
// `command` field:
//   • /reportqueue    → ephemeral reply with the current QA queue (invoking user only)
//   • /reportqueueall → posts the QA queue to the whole channel, PMs only
//     (SLACK_PM_USER_IDS allowlist); non-PMs get an ephemeral "not authorised".
//   • /report-kpis    → ephemeral leaderboard of QAs performed per consultant;
//     PM-only (same SLACK_PM_USER_IDS allowlist as /reportqueueall).
//   • /qa-logs @user  → ephemeral list of a consultant's most recent QAs (date/time,
//     report title, client and findings count); PM-only (same allowlist).
//
// The queue commands render the QA queue (reports in first- and second-round QA,
// maintained by the Plextrac webhook — see routes/plextrac-webhook.js). /report-kpis
// and /qa-logs read the QA KPI store and resolve consultants via the Plextrac users
// API, which can be slow, so they ack within Slack's 3-second window and deliver the
// result over the command's response_url.
//
// Requests are verified with the Slack signing secret (SLACK_SIGNING_SECRET) over the
// raw body, so this route MUST be mounted with a raw body parser (see index.js).

const crypto = require('crypto');
const querystring = require('querystring');
const qaQueue = require('../lib/qa-queue-store');
const slack = require('../lib/slack');
const ptUsers = require('../lib/plextrac-users');
const {
  buildKpiEntries, renderKpis, parseWindow, formatDateTime,
  parseUserMention, buildUserPeriods, renderUserStats,
  buildUserLogs, renderUserLogs, DEFAULT_LOG_LIMIT,
} = require('../lib/qa-kpi');
const log = require('../lib/logger');
const { resolveSlackActor, parseReportLink } = require('../lib/slack-actor');

// Shown when /report-kpis is given an argument it doesn't understand.
const KPI_USAGE =
  ':information_source: *`/report-kpis` usage*\n' +
  '• `/report-kpis` — last 31 days (default)\n' +
  '• `/report-kpis 90d` — rolling last N days, e.g. `90d`, `180d`, `364d` (1–3650)\n' +
  '• `/report-kpis q1` | `q2` | `q3` | `q4` — a calendar quarter this year ' +
  '(Q1 = Jan–Mar, Q2 = Apr–Jun, Q3 = Jul–Sep, Q4 = Oct–Dec)\n' +
  '• `/report-kpis q2 2025` — that quarter of a specific year\n' +
  '• `/report-kpis @user` — that person\'s stats for the last 30 & 90 days\n' +
  '• `/report-kpis help` — show this help';

// Shown when /qa-logs is given no user (or an argument it doesn't understand).
const QA_LOGS_USAGE =
  ':information_source: *`/qa-logs` usage*\n' +
  `• \`/qa-logs @user\` — that consultant's last ${DEFAULT_LOG_LIMIT} QAs ` +
  '(date/time, report title, client & findings)\n' +
  '• `/qa-logs @user 20` — limit to their last N QAs (1–100)\n' +
  '• `/qa-logs help` — show this help';

// Escapes the three characters that are special in Slack mrkdwn.
function slackEscape(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Verifies a Slack request signature: HMAC-SHA256 over `v0:<timestamp>:<rawBody>`,
// compared constant-time against the X-Slack-Signature header. Also rejects stale
// timestamps (>5 min) to blunt replay attacks.
function verifySlackSignature(signingSecret, timestamp, rawBody, signature) {
  if (!timestamp || !signature) return false;
  const age = Math.abs(Date.now() / 1000 - Number(timestamp));
  if (!Number.isFinite(age) || age > 60 * 5) return false;

  const base = `v0:${timestamp}:${rawBody}`;
  const computed = `v0=${crypto.createHmac('sha256', signingSecret).update(base).digest('hex')}`;
  const a = Buffer.from(computed);
  const b = Buffer.from(String(signature));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Renders one queue line: "• Client - <url|Report name> _(pushed <time>)_" (link
// omitted when no url, client omitted when unknown; the time is when the report
// first entered the QA queue).
function queueLine(e) {
  const name = slackEscape(e.report_name || `Report ${e.report_id}`);
  const label = e.report_url ? `<${e.report_url}|${name}>` : name;
  const head = e.client_name ? `• ${slackEscape(e.client_name)} - ${label}` : `• ${label}`;
  // Claimed in DeliveryFlow's QA queue for the round it is in (lib/qa-queue-store.js).
  const claimed = e.claimed_by?.name ? ` — claimed by ${slackEscape(e.claimed_by.name)}` : '';
  return `${head} _(pushed ${formatDateTime(e.entered_at)})_${claimed}`;
}

// Builds the full queue message from the stored entries, grouped into the two QA
// rounds and the approved reports waiting to be published. Empty sections render as
// "_None_" so the shape is always predictable.
function renderQueue(entries) {
  const section = (title, stage) => {
    const items = entries.filter((e) => e.stage === stage);
    return `*${title}:*\n${items.length ? items.map(queueLine).join('\n') : '_None_'}`;
  };
  return [
    '*QA Queue*',
    '',
    section('First Round QA', 'first'),
    '',
    section('Second Round QA', 'second'),
    '',
    section('Ready for Release', 'release'),
  ].join('\n');
}

// Fallback PM allowlist, baked in so /reportqueueall still works if SLACK_PM_USER_IDS
// is left blank in the environment. Setting SLACK_PM_USER_IDS overrides this list.
const DEFAULT_PM_USER_IDS = ['U06V88B1MEK', 'U0811891NTU', 'U09CF6MLUF3', 'U07R28NJ0KS', 'U0BL43VQ3QU']; // + Ariela Cogorodrigues

const QA_USAGE = [
  '*/qa* — run the AI QA on a report, with the results posted in this channel.',
  '• `/qa <Plextrac report link>` — review it and make the edits (backed up first, each revertable)',
  '• `/qa <Plextrac report link> check` — review it and only report what it would change',
  'You need a Plextrac account with the same email as your Slack account.',
].join('\n');

// The work behind /qa, after Slack has been answered. The run's results go in a thread
// under a message in the channel /qa was used in; refusals only to the person.
async function runAdhocQa({ clientId, reportId, mode, userId, channelId, responseUrl }) {
  const tell = (text) => slack.postToResponseUrl(responseUrl, { response_type: 'ephemeral', replace_original: false, text })
    .catch((err) => log.warn('Could not answer /qa', { reason: err.message }));
  const actor = await resolveSlackActor(userId);
  if (!actor?.plextrac) {
    log.info('Rejected /qa — Slack user is not a Plextrac user', { slack_user: userId });
    return tell(':lock: `/qa` is for people with a Plextrac account (your Slack email must match your Plextrac email).');
  }
  const base = `https://${process.env.PLEXTRAC_INSTANCE || 'cognisys.plextrac.com'}`;
  let threadTs;
  try {
    threadTs = await slack.postMessage(channelId,
      `:mag: AI QA${mode === 'check' ? ' (check only)' : ''} requested by <@${userId}> on <${base}/client/${clientId}/report/${reportId}|report ${reportId}> — results in the thread.`);
  } catch (err) {
    return tell(`:x: I can't post in this channel (${err.message}). Invite the bot, or use /qa in a channel it's in.`);
  }
  log.info('/qa started', { report_id: reportId, mode, by: actor.email });
  // Required here: qa-review loads modules that load this one.
  const { runQaIntoThread } = require('../pipeline/qa-review');
  return runQaIntoThread({
    clientId, reportId, channel: channelId, threadTs, round: 'adhoc', mode,
    requestedBy: { name: actor.name, email: actor.email, slack_id: actor.slack_id },
  });
}

function pmUserIds() {
  const fromEnv = (process.env.SLACK_PM_USER_IDS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return fromEnv.length ? fromEnv : DEFAULT_PM_USER_IDS;
}

// Computes the QA KPI leaderboard for `window` ({ label, since, until }) and
// delivers it over the slash command's response_url (the inline ack has already
// been sent). Best-effort — a failure is reported back to the user, not thrown.
async function deliverKpis(responseUrl, window) {
  if (!responseUrl) return;
  // Post the "crunching…" note over response_url (not as the slash reply) so the
  // result below can replace_original it — an ephemeral slash reply can't be.
  try {
    await slack.postToResponseUrl(responseUrl, {
      response_type: 'ephemeral',
      text: `:bar_chart: Crunching QA KPIs for the ${window.label}…`,
    });
  } catch (err) {
    log.error('Failed to post QA KPIs ack to Slack response_url', { reason: err.message });
  }
  let text;
  try {
    text = renderKpis(await buildKpiEntries(window), window && window.label);
  } catch (err) {
    log.error('Failed to build QA KPIs for Slack command', { reason: err.message });
    text = 'Sorry — could not compute QA KPIs right now. Please try again shortly.';
  }
  try {
    // replace_original overwrites the "crunching…" note with the result.
    await slack.postToResponseUrl(responseUrl, {
      response_type: 'ephemeral',
      replace_original: true,
      text,
    });
  } catch (err) {
    log.error('Failed to post QA KPIs to Slack response_url', { reason: err.message });
  }
}

// Resolves an @-mentioned Slack user to their Plextrac stats and delivers them over
// the slash command's response_url. The chain is Slack id → email (users.info) →
// Plextrac user (match on email) → cuid → per-window stats. Each hop that can't
// resolve returns a specific, actionable message instead of throwing.
async function deliverUserKpis(responseUrl, slackUserId) {
  if (!responseUrl) return;
  // Transient note over response_url so the result below can replace_original it.
  try {
    await slack.postToResponseUrl(responseUrl, {
      response_type: 'ephemeral',
      text: `:bar_chart: Looking up <@${slackUserId}>'s QA stats…`,
    });
  } catch (err) {
    log.error('Failed to post user QA KPIs ack to Slack response_url', { reason: err.message });
  }
  let text;
  try {
    const slackUser = await slack.lookupUserById(slackUserId);
    if (!slackUser || !slackUser.email) {
      text = `:warning: Couldn't read an email for <@${slackUserId}> — the bot needs the ` +
        '`users:read.email` scope and the user must have a visible email address.';
    } else {
      const ptUser = await ptUsers.findByEmail(slackUser.email);
      if (!ptUser) {
        text = `:warning: No Plextrac user matches <@${slackUserId}> (\`${slackEscape(slackUser.email)}\`). ` +
          'They may have no Plextrac account, or it uses a different email.';
      } else {
        const periods = await buildUserPeriods(ptUser.cuid);
        const name = slackUser.name || ptUser.name || slackUser.email;
        text = renderUserStats(name, periods);
      }
    }
  } catch (err) {
    log.error('Failed to build QA KPIs for user', { reason: err.message, slack_user: slackUserId });
    text = 'Sorry — could not look up that user right now. Please try again shortly.';
  }
  try {
    await slack.postToResponseUrl(responseUrl, {
      response_type: 'ephemeral',
      replace_original: true,
      text,
    });
  } catch (err) {
    log.error('Failed to post user QA KPIs to Slack response_url', { reason: err.message });
  }
}

// Resolves an @-mentioned Slack user to their most recent QAs and delivers them over
// the slash command's response_url. Same resolution chain as deliverUserKpis (Slack
// id → email → Plextrac user → cuid), then lists that consultant's last `limit` QAs.
async function deliverUserLogs(responseUrl, slackUserId, limit) {
  if (!responseUrl) return;
  // Transient note over response_url so the result below can replace_original it.
  try {
    await slack.postToResponseUrl(responseUrl, {
      response_type: 'ephemeral',
      text: `:page_facing_up: Fetching <@${slackUserId}>'s recent QA log…`,
    });
  } catch (err) {
    log.error('Failed to post QA log ack to Slack response_url', { reason: err.message });
  }
  let text;
  try {
    const slackUser = await slack.lookupUserById(slackUserId);
    if (!slackUser || !slackUser.email) {
      text = `:warning: Couldn't read an email for <@${slackUserId}> — the bot needs the ` +
        '`users:read.email` scope and the user must have a visible email address.';
    } else {
      const ptUser = await ptUsers.findByEmail(slackUser.email);
      if (!ptUser) {
        text = `:warning: No Plextrac user matches <@${slackUserId}> (\`${slackEscape(slackUser.email)}\`). ` +
          'They may have no Plextrac account, or it uses a different email.';
      } else {
        const logs = await buildUserLogs(ptUser.cuid, limit);
        const name = slackUser.name || ptUser.name || slackUser.email;
        text = renderUserLogs(name, logs);
      }
    }
  } catch (err) {
    log.error('Failed to build QA log for user', { reason: err.message, slack_user: slackUserId });
    text = 'Sorry — could not look up that user right now. Please try again shortly.';
  }
  try {
    await slack.postToResponseUrl(responseUrl, {
      response_type: 'ephemeral',
      replace_original: true,
      text,
    });
  } catch (err) {
    log.error('Failed to post QA log to Slack response_url', { reason: err.message });
  }
}

async function handler(req, res) {
  const signingSecret = process.env.SLACK_SIGNING_SECRET;
  if (!signingSecret) {
    log.error('SLACK_SIGNING_SECRET is not set — cannot verify Slack commands', {});
    return res.status(500).end();
  }

  const rawBody = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
  const timestamp = req.headers['x-slack-request-timestamp'];
  const signature = req.headers['x-slack-signature'];
  if (!verifySlackSignature(signingSecret, timestamp, rawBody, signature)) {
    log.warn('Slack command rejected — invalid signature', {});
    return res.status(401).end();
  }

  const params = querystring.parse(rawBody);
  const command = String(params.command || '').trim();
  const userId = String(params.user_id || '');

  // /qa <plextrac report link> [check] — AI QA on demand, in this channel.
  if (command === '/qa') {
    const arg = String(params.text || '').trim();
    const link = parseReportLink(arg);
    if (!link) return res.json({ response_type: 'ephemeral', text: QA_USAGE });
    const mode = /(^|\s)check\s*$/i.test(arg) ? 'check' : 'apply';
    res.json({
      response_type: 'ephemeral',
      text: `:mag: Starting AI QA${mode === 'check' ? ' (check only — nothing will be changed)' : ''}… the results will be posted in this channel.`,
    });
    runAdhocQa({ ...link, mode, userId, channelId: String(params.channel_id || ''), responseUrl: String(params.response_url || '') })
      .catch((err) => log.error('/qa failed', { reason: err.message }));
    return undefined;
  }

  // /report-kpis [help | Nd | qN [year]] — resolving consultants via the Plextrac
  // users API can exceed Slack's 3-second window, so ack immediately and deliver
  // over response_url. `help`/`-h`/`--help`/`?` shows usage; an unrecognised
  // argument shows the same usage prefixed with what wasn't understood.
  if (command === '/report-kpis') {
    // Restricted to the same PM allowlist as /reportqueueall.
    if (!pmUserIds().includes(userId)) {
      log.info('Rejected /report-kpis — user not a PM', { user_id: userId });
      return res.json({
        response_type: 'ephemeral',
        text: ':lock: `/report-kpis` is restricted to PMs.',
      });
    }

    const arg = String(params.text || '').trim();
    if (/^(help|--help|-h|-\?|\/\?|\?)$/i.test(arg)) {
      return res.json({ response_type: 'ephemeral', text: KPI_USAGE });
    }

    // @user lookup — that person's stats for the last 30 & 90 days.
    const mentionId = parseUserMention(arg);
    if (mentionId) {
      // Ack with an empty 200; the note + result are delivered over response_url
      // (see deliverUserKpis) so the result can replace the note.
      res.status(200).end();
      deliverUserKpis(String(params.response_url || ''), mentionId).catch(err =>
        log.error('QA KPIs user command failed', { reason: err.message }));
      return;
    }
    // A bare "@name" means Slack didn't escape the mention — resolution is impossible.
    if (/(^|\s)@/.test(arg)) {
      return res.json({
        response_type: 'ephemeral',
        text: ':warning: To look up a person, enable *Escape channels, users, and links sent to your app* on the ' +
          '`/report-kpis` command (Slack app → Slash Commands), then `/report-kpis @Name` will resolve them.',
      });
    }

    const window = parseWindow(arg);
    if (!window) {
      return res.json({
        response_type: 'ephemeral',
        text: `:warning: Didn't recognise \`${slackEscape(arg)}\`.\n\n${KPI_USAGE}`,
      });
    }
    // Ack with an empty 200; the note + result are delivered over response_url
    // (see deliverKpis) so the result can replace the note.
    res.status(200).end();
    deliverKpis(String(params.response_url || ''), window).catch(err =>
      log.error('QA KPIs command failed', { reason: err.message }));
    return;
  }

  // /qa-logs @user [N] — that consultant's most recent QAs. Reading + resolving via
  // the Plextrac users API can exceed Slack's 3-second window, so (like /report-kpis
  // @user) ack immediately and deliver the result over response_url.
  if (command === '/qa-logs') {
    // Restricted to the same PM allowlist as /report-kpis / /reportqueueall.
    if (!pmUserIds().includes(userId)) {
      log.info('Rejected /qa-logs — user not a PM', { user_id: userId });
      return res.json({
        response_type: 'ephemeral',
        text: ':lock: `/qa-logs` is restricted to PMs.',
      });
    }

    const arg = String(params.text || '').trim();
    if (/^(help|--help|-h|-\?|\/\?|\?)$/i.test(arg)) {
      return res.json({ response_type: 'ephemeral', text: QA_LOGS_USAGE });
    }

    const mentionId = parseUserMention(arg);
    if (mentionId) {
      // Optional trailing count, e.g. "@user 20" — the store clamps it to 1..100.
      const numMatch = arg.replace(/<@[^>]+>/, '').match(/\b(\d{1,3})\b/);
      const limit = numMatch ? Number(numMatch[1]) : DEFAULT_LOG_LIMIT;
      // Ack with an empty 200; note + result are delivered over response_url so the
      // result can replace the note.
      res.status(200).end();
      deliverUserLogs(String(params.response_url || ''), mentionId, limit).catch(err =>
        log.error('QA log command failed', { reason: err.message }));
      return;
    }
    // A bare "@name" means Slack didn't escape the mention — resolution is impossible.
    if (/(^|\s)@/.test(arg)) {
      return res.json({
        response_type: 'ephemeral',
        text: ':warning: To look up a person, enable *Escape channels, users, and links sent to your app* on the ' +
          '`/qa-logs` command (Slack app → Slash Commands), then `/qa-logs @Name` will resolve them.',
      });
    }
    // No user given — show usage.
    return res.json({ response_type: 'ephemeral', text: QA_LOGS_USAGE });
  }

  // Queue commands (/reportqueue, /reportqueueall) below.
  let entries;
  try {
    entries = await qaQueue.list();
  } catch (err) {
    log.error('Failed to read QA queue for Slack command', { reason: err.message, command });
    return res.json({
      response_type: 'ephemeral',
      text: 'Sorry — could not read the QA queue right now. Please try again shortly.',
    });
  }

  const text = renderQueue(entries);

  if (command === '/reportqueueall') {
    if (!pmUserIds().includes(userId)) {
      log.info('Rejected /reportqueueall — user not a PM', { user_id: userId });
      return res.json({
        response_type: 'ephemeral',
        text: ':lock: `/reportqueueall` is restricted to PMs. Use `/reportqueue` to see the queue privately.',
      });
    }
    return res.json({ response_type: 'in_channel', text });
  }

  // /reportqueue (default) — private to the invoking user.
  return res.json({ response_type: 'ephemeral', text });
}

module.exports = handler;
module.exports.verifySlackSignature = verifySlackSignature;
module.exports.renderQueue = renderQueue;
module.exports.deliverKpis = deliverKpis;
