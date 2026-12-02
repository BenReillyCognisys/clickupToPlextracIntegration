const crypto = require('crypto');
const { findByCuid } = require('../lib/task-store');
const deliveryflowStore = require('../lib/deliveryflow-store');
const deliveryflow = require('../lib/deliveryflow-api');
const { updateTaskStatus, getTask } = require('../lib/clickup-api');
const { getReport, listReportFindings } = require('../lib/plextrac-api');
const lookup = require('../lib/plextrac-lookup');
const { runQaReview } = require('../pipeline/qa-review');
const { postSecondRoundQa } = require('../pipeline/qa-second-round');
const { postReleaseAnnouncement } = require('../pipeline/qa-released');
const approved = require('../pipeline/qa-approved');
const statusGuard = require('../pipeline/status-guard');
const { withTaskLock } = require('../lib/task-lock');
const { crossOffReport } = require('../pipeline/reports-due');
const qaQueue = require('../lib/qa-queue-store');
const { clientNameFor } = require('../lib/qa-queue-clients');
const { requestQaFeedback } = require('../pipeline/qa-feedback');
const kpiStore = require('../lib/qa-kpi-store');
const submissionStore = require('../lib/qa-submission-store');
const { hoursLate, trackingStartMs } = require('../lib/report-lateness');
const webhookSuppression = require('../lib/webhook-suppression');
const { retestWindow } = require('../lib/retest-window');
const log = require('../lib/logger');

// Pre-integration reports carry their client/report names in the webhook `text`
// field as "<client name>||<report name>" (see the no-mapping branch below).
// Returns { clientName, reportName } or null when the text isn't in that form.
function parsePreIntegrationText(text) {
  if (typeof text !== 'string') return null;
  const idx = text.indexOf('||');
  if (idx === -1) return null;
  const clientName = text.slice(0, idx).trim();
  const reportName = text.slice(idx + 2).trim();
  if (!clientName || !reportName) return null;
  return { clientName, reportName };
}

// Status that triggers the automated AI QA review (defaults to the QA status).
const QA_TRIGGER_STATUS = process.env.PLEXTRAC_QA_STATUS || 'Ready For Review';

// QA-queue statuses (drive the /reportqueue Slack commands). A report enters the
// queue at first-round QA, moves to the second-round list when it reaches the
// second-round status, and drops off entirely once released (Published).
const QA_FIRST_STATUS  = process.env.PLEXTRAC_QA_FIRST_STATUS  || QA_TRIGGER_STATUS;
const QA_SECOND_STATUS = process.env.PLEXTRAC_QA_SECOND_STATUS || 'In Review';
const QA_RELEASED_STATUS = process.env.PLEXTRAC_RELEASED_STATUS || 'Published';
// Third round of QA: approved and ready for release (only approvers may set it — see
// pipeline/status-guard.js). Listed as "Ready for Release" in the QA queue.
const QA_APPROVED_STATUS = process.env.PLEXTRAC_APPROVED_STATUS || 'Approved';

// Base Plextrac instance URL for building report links shown in the queue.
const PLEXTRAC_BASE = `https://${process.env.PLEXTRAC_INSTANCE || 'cognisys.plextrac.com'}`;

// Report statuses that do NOT earn a QA KPI credit (see /report-kpis). The initial
// "Ready For Review" is the author submitting their OWN report for QA — not a QA
// performed on someone else's work — so it never counts. Every other status change
// counts (deduped to one credit per consultant per report in lib/qa-kpi-store.js).
// Override/extend with PLEXTRAC_KPI_EXCLUDED_STATUSES (comma-separated status names).
const KPI_EXCLUDED_STATUSES = new Set(
  (process.env.PLEXTRAC_KPI_EXCLUDED_STATUSES || QA_FIRST_STATUS)
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean)
);

function isKpiExcludedStatus(status) {
  return KPI_EXCLUDED_STATUSES.has(String(status || '').trim().toLowerCase());
}

// Number of findings in a report, or null if it can't be determined. Matches the
// shape handling the QA-review pipeline uses for the same endpoint (array or
// { data: [...] }). Best-effort — the count is context, never worth failing over.
async function countReportFindings(clientId, reportId) {
  try {
    const raw = await listReportFindings(clientId, reportId);
    const list = Array.isArray(raw) ? raw : (raw?.data || []);
    return list.length;
  } catch (err) {
    log.warn('Could not count report findings for QA KPI', {
      reason: err.message, client_id: clientId, report_id: reportId,
    });
    return null;
  }
}

// Credits the actor who moved a report into `reportStatus` with one QA (for the
// /report-kpis leaderboard) — unless the actor is unknown or the status is excluded
// (the initial "Ready For Review"). The store dedups to one credit per consultant
// per report, so repeatedly flipping a report's status never inflates the count. We
// also record the report's findings count (report size) so the leaderboard can tell
// apart consultants QA'ing large vs short reports; it's only fetched for a genuinely
// new credit (has() guard), so duplicate flips cost no extra Plextrac call.
// Best-effort: any failure is logged and swallowed so it never disrupts the webhook.
async function recordQaKpi(reportStatus, actorCuid, ctx) {
  if (typeof actorCuid !== 'string' || !actorCuid) return;
  if (isKpiExcludedStatus(reportStatus)) return;
  try {
    if (await kpiStore.has(ctx.reportId, actorCuid)) return; // already credited

    const findingsCount = await countReportFindings(ctx.clientId, ctx.reportId);
    const counted = await kpiStore.record({ ...ctx, actorCuid, status: reportStatus, findingsCount });
    if (counted) {
      log.info('QA KPI credit recorded', {
        actor_cuid: actorCuid, report_id: ctx.reportId, status: reportStatus, findings: findingsCount,
      });
    }
  } catch (err) {
    log.error('Failed to record QA KPI', {
      reason: err.message, report_id: ctx.reportId, actor_cuid: actorCuid, status: reportStatus,
    });
  }
}

// The status a report reaches when its author submits it for QA. Reaching it is the
// "report submitted" event whose lateness the /report-kpis @user view reports. Same
// as the initial "Ready For Review" by default; override with PLEXTRAC_SUBMIT_STATUS.
const SUBMIT_STATUS = (process.env.PLEXTRAC_SUBMIT_STATUS || QA_FIRST_STATUS).trim().toLowerCase();

function isSubmitStatus(status) {
  return String(status || '').trim().toLowerCase() === SUBMIT_STATUS;
}

// Records a report's first submission (author → "Ready For Review") with how late it
// was vs the ClickUp due date, for the /report-kpis @user lateness stats. Only runs
// for mapped reports (a ClickUp task is needed for the due date) and only once per
// report (submissionStore dedups), so the due date is fetched at most once. Lateness
// starts at 09:00 the next working day after the due date (report-lateness.js).
// Best-effort: any failure is logged and swallowed so it never disrupts the webhook.
async function recordSubmission(reportStatus, actorCuid, ctx) {
  if (!isSubmitStatus(reportStatus)) return;
  if (typeof actorCuid !== 'string' || !actorCuid) return;
  if (!ctx.clickupTaskId) return; // pre-integration report: no ClickUp due date to measure
  try {
    if (await submissionStore.has(ctx.reportId)) return; // already recorded the first submission

    const submittedAt = new Date();
    let dueDate = null, trackingStart = null, lateHours = null;
    try {
      const task = await getTask(ctx.clickupTaskId);
      const due = task?.due_date != null ? Number(task.due_date) : null;
      if (due) {
        dueDate = due;
        trackingStart = trackingStartMs(due);
        lateHours = hoursLate(due, submittedAt.getTime());
      }
    } catch (err) {
      log.warn('Could not fetch ClickUp due date for submission lateness (recording submission without it)', {
        reason: err.message, clickup_task_id: ctx.clickupTaskId, report_id: ctx.reportId,
      });
    }

    const counted = await submissionStore.record({
      reportId: ctx.reportId, actorCuid, clickupTaskId: ctx.clickupTaskId,
      dueDate, trackingStart, submittedAt, hoursLate: lateHours,
    });
    if (counted) {
      log.info('QA submission recorded', {
        actor_cuid: actorCuid, report_id: ctx.reportId, hours_late: lateHours,
      });
    }
  } catch (err) {
    log.error('Failed to record QA submission', {
      reason: err.message, report_id: ctx.reportId, actor_cuid: actorCuid,
    });
  }
}

// Maintains the QA queue from a report's current status: add/move it for the two QA
// rounds and the approved (ready-for-release) stage, remove it on release, and ignore every other status. Best-effort — any
// failure is logged and swallowed so it never disrupts the rest of the webhook.
async function updateQaQueue(reportStatus, { reportId, cuid, clientId, clientName: knownName, reportName, actorCuid }) {
  const reportUrl = `${PLEXTRAC_BASE}/client/${clientId}/report/${reportId}`;
  // Queued without a client name (e.g. a DeliveryFlow engagement recorded without one):
  // read it from Plextrac, so the queue never shows an unknown client.
  const queues = [QA_FIRST_STATUS, QA_SECOND_STATUS, QA_APPROVED_STATUS].includes(reportStatus);
  const clientName = knownName || (queues ? await clientNameFor(clientId) : null);
  // actorCuid: who moved the report into this round (the author for the first round,
  // the first QA for the second), shown on DeliveryFlow's QA queue page.
  const base = { reportId, cuid, clientId, clientName, reportName, reportUrl, actorCuid };
  try {
    if (reportStatus === QA_FIRST_STATUS) {
      await qaQueue.upsert({ ...base, stage: 'first' });
    } else if (reportStatus === QA_SECOND_STATUS) {
      await qaQueue.upsert({ ...base, stage: 'second' });
    } else if (reportStatus === QA_APPROVED_STATUS) {
      await qaQueue.upsert({ ...base, stage: 'release' });
    } else if (reportStatus === QA_RELEASED_STATUS) {
      await qaQueue.remove(reportId);
    }
  } catch (err) {
    log.error('Failed to update QA queue', { reason: err.message, report_id: reportId, status: reportStatus });
  }
}

// Plextrac signature: HMAC-SHA256(secret, rawBody), header: X-Authorization-HMAC-256
function verifySignature(secret, rawBody, header) {
  const computed    = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const headerBuf   = Buffer.from(header || '');
  const computedBuf = Buffer.from(computed);
  return headerBuf.length === computedBuf.length && crypto.timingSafeEqual(headerBuf, computedBuf);
}

// A DeliveryFlow engagement's report as the mapping the rest of the handler reads
// (the shape of a ClickUp task mapping, without a ClickUp task).
function mappingFromEngagement(record) {
  return {
    plextrac_client_id: record.plextrac_client_id,
    plextrac_report_id: record.plextrac_report_id,
    task_name:          record.report_name,
    client_name:        record.client_name,
  };
}

// On Published, the free retest offer: Critical and High counts and the last day the
// retest can take place (lib/retest-window.js). Null if the findings can't be read —
// the status still goes, and DeliveryFlow leaves the Retest step for a person.
async function retestFor(record, reportStatus) {
  if (reportStatus !== QA_RELEASED_STATUS) return null;
  try {
    return await retestWindow({ clientId: record.plextrac_client_id, reportId: record.plextrac_report_id });
  } catch (err) {
    log.error('Could not work out the retest window for DeliveryFlow', {
      reason: err.message, engagementId: record.engagement_id, report_id: record.plextrac_report_id,
    });
    return null;
  }
}

// The DeliveryFlow counterpart of the ClickUp status sync below: every status change
// of an engagement's report is sent to DeliveryFlow as a report_status event, and
// DeliveryFlow moves the project on (QA, Report Published, the Retest step). Best-effort
// and logged — the QA automations above have already run, and Plextrac is never retried.
async function forwardReportStatus(record, reportStatus, report) {
  if (!deliveryflow.isConfigured()) {
    log.warn('Plextrac report status not sent to DeliveryFlow — DELIVERYFLOW_EVENTS_URL is not set', {
      engagementId: record.engagement_id, status: reportStatus,
    });
    return 'not_configured';
  }
  const retest = await retestFor(record, reportStatus);
  try {
    await deliveryflow.sendEvent('report_status', { engagementId: record.engagement_id, dealId: record.deal_id ?? null }, {
      status:     reportStatus,
      reportId:   record.plextrac_report_id != null ? String(record.plextrac_report_id) : null,
      reportName: report?.name || record.report_name || null,
      reportUrl:  `${PLEXTRAC_BASE}/client/${record.plextrac_client_id}/report/${record.plextrac_report_id}`,
      ...(retest ? { retest } : {}),
    });
    log.info('Plextrac report status sent to DeliveryFlow', {
      engagementId: record.engagement_id, status: reportStatus, report_id: record.plextrac_report_id,
    });
    return 'sent';
  } catch (err) {
    log.error('Failed to send Plextrac report status to DeliveryFlow', {
      reason: err.message, engagementId: record.engagement_id, status: reportStatus,
    });
    return 'failed';
  }
}

// Plextrac status → ClickUp status (only statuses we act on)
const STATUS_MAP = {
  'Ready For Review': process.env.CLICKUP_STATUS_QA      || 'QA / Reviewing',
  'Published':        process.env.CLICKUP_STATUS_COMPLETE || 'Completed',
};

async function handler(req, res) {
  const secret = process.env.PLEXTRAC_WEBHOOK_SECRET;
  if (!secret) {
    log.error('PLEXTRAC_WEBHOOK_SECRET is not set — rejecting request', {});
    return res.status(500).end();
  }
  const sig = req.headers['x-authorization-hmac-256'];
  if (!sig || !verifySignature(secret, req.body.toString(), sig)) {
    log.warn('Plextrac webhook rejected — invalid signature', {});
    return res.status(401).end();
  }

  // Acknowledge immediately so Plextrac doesn't retry
  res.status(200).end();

  let payload;
  try {
    payload = JSON.parse(req.body.toString());
  } catch {
    log.warn('Plextrac webhook — failed to parse JSON body', {});
    return;
  }

  // `actorCuid` identifies the user who triggered the status change (per Plextrac
  // support). It is not on every legacy payload, so all downstream use is optional.
  const { event, targetCuid, targetType, text, actorCuid } = payload;

  if (event !== 'ReportStatusChanged' || targetType !== 'report' || typeof targetCuid !== 'string' || !targetCuid) {
    return;
  }

  // A client merge is importing this report into another client: the event is the
  // merge's doing, not a real status change (lib/webhook-suppression.js).
  if (await webhookSuppression.isSuppressed({ cuid: targetCuid, text })) {
    log.info('Plextrac webhook ignored — report is being moved by a client merge', { cuid: targetCuid, text });
    return;
  }

  // One report's events are handled one at a time, so each sees the status the last
  // one left (the status guard puts a report back to it).
  await withTaskLock(`plextrac-status:${targetCuid}`, () => processStatusChange({ payload, targetCuid, text, actorCuid }));
}

async function processStatusChange({ payload, targetCuid, text, actorCuid }) {
  // Look up the ClickUp task mapping using the report's CUID
  let mapping = await findByCuid(targetCuid).catch(err => {
    log.error('MongoDB CUID lookup failed', { reason: err.message, cuid: targetCuid });
    return null;
  });

  // Tracks whether this report has a ClickUp task mapping. Reports created before
  // the ClickUp integration existed have no mapping — we still run the QA review
  // for them (below), but skip the ClickUp status sync since there is no task.
  let mapped = true;

  // The DeliveryFlow engagement behind the report, when it is one: found by the cuid
  // recorded when break.services created the report, else (below) by the report id
  // the name-based fallback resolves.
  let engagement = null;
  if (!mapping) {
    engagement = await deliveryflowStore.findByReportCuid(targetCuid).catch(err => {
      log.error('DeliveryFlow engagement lookup by CUID failed', { reason: err.message, cuid: targetCuid });
      return null;
    });
    if (engagement) {
      mapped = false;
      mapping = mappingFromEngagement(engagement);
      log.info('Plextrac webhook — report belongs to a DeliveryFlow engagement', {
        cuid: targetCuid, engagementId: engagement.engagement_id, report_id: engagement.plextrac_report_id,
      });
    }
  }

  if (!mapping) {
    // Backwards compatibility for reports created before the ClickUp integration:
    // they have no CUID mapping. Plextrac's webhook can't send numeric IDs (only
    // the %CLIENT_NAME% / %REPORT_NAME% template variables resolve), so the
    // webhook `text` field is configured as "<client name>||<report name>" and we
    // resolve the numeric client/report IDs back through the Plextrac API.
    const parsed = parsePreIntegrationText(text);
    if (!parsed) {
      log.warn('Plextrac webhook — no mapping and payload text not in "<client>||<report>" form', {
        cuid: targetCuid, payload: JSON.stringify(payload),
      });
      return;
    }

    // The cuid tells apart reports that share a name (a merge or re-import leaves
    // duplicates), so the status read below is the changed report's own.
    const ids = await lookup.resolveClientAndReport({ ...parsed, cuid: targetCuid }).catch(err => {
      log.error('Failed to resolve client/report IDs for unmapped report', {
        reason: err.message, cuid: targetCuid,
      });
      return null;
    });
    if (!ids) {
      log.warn('Plextrac webhook — could not resolve client/report from payload names', {
        cuid: targetCuid, client: parsed.clientName, report: parsed.reportName,
      });
      return;
    }

    mapped = false;
    mapping = {
      plextrac_client_id: ids.clientId,
      plextrac_report_id: ids.reportId,
      task_name:          parsed.reportName,
      client_name:        parsed.clientName,
    };
    // A DeliveryFlow report whose cuid wasn't recorded (Plextrac returned none when it
    // was created) is still found by its id.
    engagement = await deliveryflowStore.findByReportId(ids.reportId).catch(() => null);
    log.info('Plextrac webhook — no mapping found; resolved IDs from payload names', {
      cuid: targetCuid, client_id: ids.clientId, report_id: ids.reportId,
      engagementId: engagement?.engagement_id ?? null,
    });
  }

  // Fetch the report from Plextrac to get the current status — the webhook
  // payload only contains the list of configured trigger statuses, not the
  // status the report just changed to.
  let report;
  try {
    report = await getReport(mapping.plextrac_client_id, mapping.plextrac_report_id);
  } catch (err) {
    log.error('Failed to fetch Plextrac report', {
      reason: err.message,
      client_id: mapping.plextrac_client_id,
      report_id: mapping.plextrac_report_id,
    });
    return;
  }

  const reportStatus = report?.status;
  if (!reportStatus) {
    log.warn('Plextrac report response missing status field', {
      cuid: targetCuid,
      report_id: mapping.plextrac_report_id,
    });
    return;
  }

  // Is the person who made this change allowed to set this status? Approved and
  // Published are restricted (config/report-status-permissions.js). If not, the report
  // is put back and the ready-for-release channel told — and NOTHING below runs: no QA
  // posts, release announcement or exports, queue, KPI, ClickUp or DeliveryFlow
  // updates. Changes break.services made itself also stop here.
  const guard = await statusGuard.guardStatusChange({
    cuid:         targetCuid,
    actorCuid,
    status:       reportStatus,
    clientId:     mapping.plextrac_client_id,
    reportId:     mapping.plextrac_report_id,
    clientName:   mapping.client_name,
    reportName:   report?.name || mapping.task_name,
    plextracBase: PLEXTRAC_BASE,
  });
  if (!guard.proceed) return;

  // The queue entry as it was before this change: which round the report is leaving
  // and who moved it there — what the QA feedback request below needs.
  const priorQueueEntry = await qaQueue.get(mapping.plextrac_report_id).catch((err) => {
    log.warn('Could not read the QA queue entry before updating it', { reason: err.message, report_id: mapping.plextrac_report_id });
    return null;
  });

  // Keep the QA queue (the /reportqueue Slack commands) in step with the report's
  // status. Runs for mapped and pre-integration reports alike, before the mapped-only
  // ClickUp sync below, so both show up in the queue.
  await updateQaQueue(reportStatus, {
    reportId:   mapping.plextrac_report_id,
    cuid:       targetCuid,
    clientId:   mapping.plextrac_client_id,
    clientName: mapping.client_name,
    reportName: report?.name || mapping.task_name,
    actorCuid,
  });

  // Credit the consultant who made this status change on the QA leaderboard
  // (/report-kpis). Runs for mapped and pre-integration reports alike.
  await recordQaKpi(reportStatus, actorCuid, {
    reportId:   mapping.plextrac_report_id,
    clientId:   mapping.plextrac_client_id,
    reportCuid: targetCuid,
    clientName: mapping.client_name,
    reportName: report?.name || mapping.task_name,
  });

  // Record report-submission lateness (author → "Ready For Review") for the
  // /report-kpis @user view. No-ops for non-submit statuses and pre-integration
  // reports (no ClickUp task).
  await recordSubmission(reportStatus, actorCuid, {
    reportId:      mapping.plextrac_report_id,
    clickupTaskId: mapping.clickup_task_id,
  });

  // When the report enters the QA status, kick off the automated AI QA review.
  // Fire-and-forget so the (fast) ClickUp status sync below isn't blocked by the
  // (slower, billable) review; runQaReview logs its own outcome and errors.
  // `actorCuid` is whoever submitted the report for QA — the review @-mentions them
  // if any of the report's custom fields are empty.
  if (reportStatus === QA_TRIGGER_STATUS) {
    runQaReview(mapping, { actorCuid }).catch(err => {
      log.error('QA review pipeline threw', {
        reason: err.message,
        cuid: targetCuid,
        report_id: mapping.plextrac_report_id,
      });
    });
  }

  // When the report reaches the second-round QA status, the first round is complete:
  // announce it to #pt-second-round-qa, pinging the second-round reviewers and crediting
  // whoever did the first QA (the actor who made this status change). The report object
  // is passed through so the announcement can run the empty-custom-field check without
  // re-fetching it. Fire-and-forget so the ClickUp sync below isn't blocked by the
  // cuid→name resolution; it logs its own errors.
  if (reportStatus === QA_SECOND_STATUS) {
    postSecondRoundQa({
      clientId:   mapping.plextrac_client_id,
      clientName: mapping.client_name,
      clientUrl:  `${PLEXTRAC_BASE}/client/${mapping.plextrac_client_id}`,
      reportName: report?.name || mapping.task_name,
      reportUrl:  `${PLEXTRAC_BASE}/client/${mapping.plextrac_client_id}/report/${mapping.plextrac_report_id}`,
      actorCuid,
      reportId:   mapping.plextrac_report_id,
      report,
    }).catch(err => {
      log.error('Second-round QA announcement threw', {
        reason: err.message, cuid: targetCuid, report_id: mapping.plextrac_report_id,
      });
    });
  }

  // A QA round finished with the report moving forward: whoever moved it did that
  // round's QA, and gets a private link to rate the report (pipeline/qa-feedback.js).
  // In Review → the first round is done; Approved → the second. Fire-and-forget,
  // self-logging; nothing is posted to a channel.
  const feedbackRound = reportStatus === QA_SECOND_STATUS ? 'first'
    : reportStatus === QA_APPROVED_STATUS ? 'second' : null;
  if (feedbackRound) {
    requestQaFeedback({
      round:        feedbackRound,
      actorCuid,
      prior:        priorQueueEntry,
      reportId:     mapping.plextrac_report_id,
      reportCuid:   targetCuid,
      clientName:   mapping.client_name,
      reportName:   report?.name || mapping.task_name,
      reportUrl:    `${PLEXTRAC_BASE}/client/${mapping.plextrac_client_id}/report/${mapping.plextrac_report_id}`,
      engagementId: engagement?.engagement_id || null,
    }).catch(() => {});
  }

  // When the report reaches Approved, the third round of QA is done: announce it in the
  // ready-for-release channel, pinging the publishers. Fire-and-forget, self-logging.
  if (reportStatus === QA_APPROVED_STATUS) {
    approved.postApprovedAnnouncement({
      clientId:   mapping.plextrac_client_id,
      clientName: mapping.client_name,
      clientUrl:  `${PLEXTRAC_BASE}/client/${mapping.plextrac_client_id}`,
      reportName: report?.name || mapping.task_name,
      reportUrl:  `${PLEXTRAC_BASE}/client/${mapping.plextrac_client_id}/report/${mapping.plextrac_report_id}`,
      actorCuid,
      reportId:   mapping.plextrac_report_id,
      report,
    }).catch(err => {
      log.error('Approved announcement threw', {
        reason: err.message, cuid: targetCuid, report_id: mapping.plextrac_report_id,
      });
    });
  }

  // When the report reaches the released status, it has cleared release QA and gone out:
  // announce it, pinging the release reviewers and crediting whoever released it (the
  // actor who made this status change). Fire-and-forget so the ClickUp sync below isn't
  // blocked by the cuid→name resolution; it logs its own errors. The report object is
  // passed through for the empty-custom-field check, as above.
  if (reportStatus === QA_RELEASED_STATUS) {
    postReleaseAnnouncement({
      clientId:   mapping.plextrac_client_id,
      clientName: mapping.client_name,
      clientUrl:  `${PLEXTRAC_BASE}/client/${mapping.plextrac_client_id}`,
      reportName: report?.name || mapping.task_name,
      reportUrl:  `${PLEXTRAC_BASE}/client/${mapping.plextrac_client_id}/report/${mapping.plextrac_report_id}`,
      actorCuid,
      reportId:   mapping.plextrac_report_id,
      report,
    }).catch(err => {
      log.error('Release announcement threw', {
        reason: err.message, cuid: targetCuid, report_id: mapping.plextrac_report_id,
      });
    });
  }

  // A DeliveryFlow engagement's report: DeliveryFlow is told the new status.
  if (engagement) {
    await forwardReportStatus(engagement, reportStatus, report);
  }

  // Pre-integration reports have no ClickUp task to update — the QA review above
  // is the only action we take for them.
  if (!mapped) {
    log.info('Plextrac report status change — no ClickUp mapping, skipping status sync', {
      cuid: targetCuid, status: reportStatus,
    });
    return;
  }

  const clickupStatus = STATUS_MAP[reportStatus];
  if (!clickupStatus) {
    // Status we don't act on (Draft, In Review, Approved, etc.)
    log.info('Plextrac report status change — no ClickUp action required', {
      cuid: targetCuid,
      status: reportStatus,
    });
    return;
  }

  try {
    await updateTaskStatus(mapping.clickup_task_id, clickupStatus);
    log.info('ClickUp task status updated from Plextrac', {
      plextrac_status: reportStatus,
      clickup_status:  clickupStatus,
      report_id:       mapping.plextrac_report_id,
      clickup_task_id: mapping.clickup_task_id,
      task:            mapping.task_name,
    });
  } catch (err) {
    log.error('Failed to update ClickUp task status', {
      reason:          err.message,
      clickup_task_id: mapping.clickup_task_id,
      report_id:       mapping.plextrac_report_id,
    });
  }

  // Cross the report off the weekly reports-due message once it's Completed. Runs
  // even if the status sync above failed (the report is done regardless), and
  // self-filters via isDoneStatus, so non-done statuses (e.g. QA / Reviewing) no-op.
  try {
    const { updated } = await crossOffReport(mapping.clickup_task_id, clickupStatus);
    if (updated) {
      log.info('Report crossed off reports-due message from Plextrac', {
        clickup_task_id: mapping.clickup_task_id, clickup_status: clickupStatus,
      });
    }
  } catch (err) {
    log.error('Failed to cross off report from Plextrac status change', {
      reason: err.message, clickup_task_id: mapping.clickup_task_id,
    });
  }
}

module.exports = handler;
module.exports.forwardReportStatus = forwardReportStatus;
