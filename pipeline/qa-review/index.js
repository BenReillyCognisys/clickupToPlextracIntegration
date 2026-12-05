// Automated QA, triggered by the Plextrac webhook (and /qa in Slack).
//
//   Ready For Review  runQaReview         first round: the full review, edits made
//                                        (after a .ptrac backup), results in
//                                        #pt-first-round-qa
//   In Review         runQaIntoThread     second round: only what changed since, in
//                                        the second-round announcement's thread
//                                        (pipeline/qa-second-round.js)
//   /qa <link>        runQaIntoThread     on demand, in the channel it was run from
//
// What QA may and may not change, and how edits are reverted, is in docs/qa-review.md.
// QA_MODE=check makes every run report-only (nothing written to Plextrac).

const api = require('../../lib/plextrac-api');
const log = require('../../lib/logger');
const slack = require('../../lib/slack');
const fields = require('./report-fields');
const { resolveActorMention } = require('./empty-fields');
const qaQueue = require('../../lib/qa-queue-store');
// Through the module objects, so tests can stand in for the run and the Slack post.
const run = require('./run');
const slackReport = require('./slack-report');
const { defaultStore } = require('../../lib/qa-run-store');
const { withTaskLock } = require('../../lib/task-lock');

// #pt-first-round-qa channel id (override via env).
const FIRST_ROUND_QA_CHANNEL = process.env.SLACK_FIRST_ROUND_QA_CHANNEL || 'C0B9D6487HR';

const defaultMode = () => (String(process.env.QA_MODE || 'apply').toLowerCase() === 'check' ? 'check' : 'apply');

// Escapes the three characters that are special in Slack mrkdwn link text.
function slackEscape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Builds the parent message with the client and report names hyperlinked.
//   Client: <client> - <report> ready for first round of QA
function buildFirstRoundMessage({ clientName, clientUrl, reportName, reportUrl }) {
  const client = clientUrl ? `<${clientUrl}|${slackEscape(clientName)}>` : slackEscape(clientName);
  const report = reportUrl ? `<${reportUrl}|${slackEscape(reportName)}>` : slackEscape(reportName);
  return `Client: ${client} - ${report} ready for first round of QA`;
}

/**
 * Runs QA on a report and posts the results into a Slack thread. Never throws: a
 * failure is logged and, where possible, posted in the thread.
 *
 * @param {object} args
 * @param {string} args.channel
 * @param {string|null} args.threadTs   thread to post into (null: a new message)
 * @param {'first'|'second'|'adhoc'} args.round
 * @param {'apply'|'check'} [args.mode]
 * @param {string|null} [args.actorCuid]  Plextrac user to @ about empty custom fields
 * @param {object|null} [args.requestedBy]  { name, email } for ad-hoc runs
 * @param {Function} [args.onStarted]  called with the run record once it exists
 */
async function runQaIntoThread({
  clientId, reportId, channel, threadTs = null, round, mode = defaultMode(), actorCuid = null, requestedBy = null,
  store = defaultStore(), onStarted = null,
}) {
  try {
    // One run per report at a time: a webhook run and a /qa run never edit it together.
    const result = await withTaskLock(`qa-run:${reportId}`, () => run.runQa({
      clientId, reportId, round, mode, requestedBy, store,
      onStarted: async (started) => {
        if (channel && threadTs) {
          const link = await slack.permalink(channel, threadTs).catch(() => null);
          await store.updateRun(started.run_id, { slack: { channel, ts: threadTs, url: link } });
        }
        if (onStarted) onStarted(started);
      },
    }));
    const submitter = result.emptyFields.length ? await resolveActorMention(actorCuid) : null;
    const ts = await slackReport.postRunToThread(slack, { channel, threadTs, result, submitter });
    if (!threadTs && ts) {
      const link = await slack.permalink(channel, ts).catch(() => null);
      await store.updateRun(result.run.run_id, { slack: { channel, ts, url: link } });
    }
    return result;
  } catch (err) {
    log.error('QA run failed before it could report', { report_id: reportId, round, reason: err.message });
    try {
      const text = `:warning: AI QA could not run on this report: ${slackEscape(err.message)}`;
      if (threadTs) await slack.postReply(channel, threadTs, text);
      else await slack.postMessage(channel, text);
    } catch { /* already logged */ }
    return null;
  }
}

/**
 * First-round QA: the report has just been submitted (Ready For Review).
 *
 * @param {object} mapping  { plextrac_client_id, plextrac_report_id, task_name, client_name }
 * @param {object} [options]
 * @param {string} [options.actorCuid]  whoever submitted the report (for empty fields)
 */
async function runQaReview(mapping, { actorCuid } = {}) {
  const clientId = mapping.plextrac_client_id;
  const reportId = mapping.plextrac_report_id;
  log.info('QA review started', { client_id: clientId, report_id: reportId, task: mapping.task_name });

  // Gate on status BEFORE spending anything.
  const report = await api.getReport(clientId, reportId);
  const qaStatus = process.env.PLEXTRAC_QA_STATUS;
  if (qaStatus && report?.status && report.status !== qaStatus) {
    log.info('QA review skipped — report not in QA status', { report_id: reportId, status: report.status, expected: qaStatus });
    return { skipped: true };
  }

  let clientName = mapping.client_name;
  try {
    clientName = fields.clientNameFromRecord(await api.getClient(clientId), clientName);
  } catch (err) {
    log.warn('Could not fetch client record — falling back to mapping name', { reason: err.message });
  }

  // Announce first, so the channel knows the moment review begins.
  const base = `https://${process.env.PLEXTRAC_INSTANCE || 'cognisys.plextrac.com'}`;
  const parent = buildFirstRoundMessage({
    clientName, clientUrl: `${base}/client/${clientId}`,
    reportName: report?.name || mapping.task_name || `Report ${reportId}`, reportUrl: `${base}/client/${clientId}/report/${reportId}`,
  });
  let threadTs = null;
  try {
    threadTs = await slack.postMessage(FIRST_ROUND_QA_CHANNEL, parent);
  } catch (err) {
    log.error('Failed to post first-round QA message to Slack', { reason: err.message });
  }
  if (threadTs) {
    qaQueue.setThread({ reportId, stage: 'first', channel: FIRST_ROUND_QA_CHANNEL, ts: threadTs }).catch((err) =>
      log.warn('Could not record the first-round QA thread on the queue', { reason: err.message, report_id: reportId }));
  }

  return runQaIntoThread({ clientId, reportId, channel: FIRST_ROUND_QA_CHANNEL, threadTs, round: 'first', actorCuid });
}

module.exports = { runQaReview, runQaIntoThread, buildFirstRoundMessage, FIRST_ROUND_QA_CHANNEL };
