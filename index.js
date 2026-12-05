require('dotenv').config();
const express = require('express');
const rateLimit = require('express-rate-limit');
const cron = require('node-cron');
const { validateToken } = require('./lib/clickup-api');
const { runAuthFormCheck, reconcileAuthFormMessage } = require('./pipeline/auth-form-check');
const { runReportsDueCheck } = require('./pipeline/reports-due');
const { runStartDateWatch } = require('./pipeline/start-date-watch');
const { seedQaQueue } = require('./pipeline/qa-queue-seed');
const { startAvailabilityCache, requireApiKey } = require('./lib/availability-cache');
const { checkRenderer } = require('./lib/pdf-renderer');
const { isEnabled: isDocumentEnabled } = require('./pipeline/client-documents');
const CLIENT_DOCUMENTS = require('./config/client-documents');
const log = require('./lib/logger');
const app = express();
const PORT = process.env.PORT || 4000;

// Trust nginx as the first proxy so express-rate-limit can read the real client IP
// from X-Forwarded-For without throwing ERR_ERL_UNEXPECTED_X_FORWARDED_FOR.
// Test push from VM.
app.set('trust proxy', 1);

const webhookLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
});

// Rate limiter for the manual job-trigger endpoints (/jobs/*). Mounted BEFORE the
// X-API-Key check so failed-auth attempts (e.g. brute-forcing the key) are throttled
// too. The scheduling API (/availability, /schedule) is intentionally NOT limited
// here: the frontend calls it frequently and many users share one API key, so an
// IP-based limit would throttle legitimate traffic.
const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
});

// Both webhook routes need raw body buffers for HMAC signature verification.
// 5mb, not 100kb: ClickUp sends before/after history_items, so an update to a task
// with a long description (e.g. one carrying our auth-form block) easily exceeds 100kb.
app.post('/webhook/clickup',
  webhookLimiter,
  express.raw({ type: 'application/json', limit: '5mb' }),
  require('./routes/clickup-webhook')
);

// The Plextrac webhook handles both the ClickUp status sync and (when a report
// enters the QA status) the automated AI QA review — see routes/plextrac-webhook.js.
app.post('/webhook/plextrac',
  webhookLimiter,
  express.raw({ type: 'application/json', limit: '5mb' }),
  require('./routes/plextrac-webhook')
);

// Slack slash commands (/reportqueue, /reportqueueall). Needs the raw urlencoded body
// for Slack signing-secret verification, so it's mounted before express.json().
app.post('/slack/commands',
  webhookLimiter,
  express.raw({ type: 'application/x-www-form-urlencoded', limit: '16kb' }),
  require('./routes/slack-command')
);

// Slack buttons (AI QA reverts, release-check holds). Raw body for signature
// verification, like the commands above. Slack app → Interactivity → Request URL.
app.post('/slack/interactions',
  webhookLimiter,
  express.raw({ type: 'application/x-www-form-urlencoded', limit: '256kb' }),
  require('./routes/slack-interactions')
);

app.use(express.json());

app.get('/', (req, res) => {
  res.status(200).send('ClickUp → Plextrac integration API is running.');
});

// CORS for the browser-facing scheduling API. The /webhook/* routes above are
// server-to-server (signed ClickUp/Plextrac callbacks) and intentionally get no
// CORS. Mirrors the permissive, credentialed CORS the sfe-portal previously
// applied to these endpoints, and answers the preflight the X-API-Key header
// triggers. Lock it down by setting SCHEDULING_ALLOWED_ORIGINS to a
// comma-separated allowlist; left blank, any origin is reflected.
const SCHEDULING_ALLOWED_ORIGINS = (process.env.SCHEDULING_ALLOWED_ORIGINS || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

function schedulingCors(req, res, next) {
  const origin = req.headers.origin;
  if (origin && (SCHEDULING_ALLOWED_ORIGINS.length === 0 || SCHEDULING_ALLOWED_ORIGINS.includes(origin))) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-API-Key');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
}

// ClickUp scheduling API (X-API-Key required), backed by a background-refreshed
// availability/service-types cache started below:
//   GET  /availability/pentest?testType=X&days=N — earliest consultant slots
//   GET  /availability/freeblackbox               — half-day Free Black Box Test slots
//   GET  /availability/internalaudit?days=N       — earliest slots by day count
//   POST /schedule/pentest                        — create an engagement task
app.use('/availability', schedulingCors, require('./routes/availability'));
app.use('/schedule', schedulingCors, require('./routes/schedule'));

// SFE-portal → break.services action endpoints (X-API-Key: BREAK_SERVICES_API_KEY):
//   POST /clickup/merged-auth-form    — comment the merged auth-form link onto every
//                                       related task (idempotent per merged-form token)
//   POST /clickup/finalised-auth-form — download the signed form from Google Drive
//                                       and attach it to each related task
//   POST /clickup/extra-urls          — comment + Slack-alert a Free Black Box form
//                                       that scoped more than one URL
//   POST /clickup/schedule-task       — write resolved start/due dates onto a task and
//                                       record the client's report deadline on its
//                                       "Report Due" field (dates and deadline are
//                                       independently optional; repeat Free Black Box
//                                       submissions never move an existing booking)
//   POST /clickup/test-files-uploaded — a client uploaded their test files to the
//                                       portal: tick the task's completion box
//                                       (called on every upload, so a re-tick is a
//                                       no-op)
// These are server-to-server (not browser) calls, so they get no CORS. The key
// check lives inside the router; apiLimiter throttles failed-auth attempts, matching
// the /jobs/* endpoints.
app.use('/clickup', apiLimiter, require('./routes/clickup-actions'));

// DeliveryFlow → break.services (X-API-Key: DELIVERYFLOW_API_KEY, else AVAILABILITY_API_KEY):
//   POST /api/deliveryflow/auth-form — create-or-return the client authorisation form
//                                      for a DeliveryFlow engagement (generated by the
//                                      portal) and record the engagement's deal id
//   POST /api/deliveryflow/auth-form/update — the engagement's testing type changed in
//                                      DeliveryFlow: re-scope the form and rename (or
//                                      create) the Plextrac report, as a ClickUp rename
// Server-to-server, so no CORS; rate-limited like the /clickup actions above.
//
// Every /api/deliveryflow/* request is logged (console / PM2 / LOG_FILE and the
// deliveryflow_request_log collection) before anything can refuse it — see
// lib/deliveryflow-request-log.js. Read the stored log, newest first, with
//   GET /api/deliveryflow/requests?engagementId=…&failed=1&limit=50
// (X-API-Key: AVAILABILITY_API_KEY). It sits ahead of the logger so reading the log
// doesn't add to it. One rate limiter covers both routers below.
const { logDeliveryFlowRequests, listRequests } = require('./lib/deliveryflow-request-log');

// DeliveryFlow's PT QA queue page (routes/deliveryflow-qa-queue.js): the reports in
// first- and second-round QA, and claiming one for a round (X-API-Key: the DeliveryFlow
// key). Ahead of the request log, since the page refreshes the list often; claims and
// releases are logged by the route. Its own limiter: every viewer's refresh arrives
// from DeliveryFlow's servers, so the 60/min shared one would soon be used up.
const qaQueueLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: Number(process.env.QA_QUEUE_RATE_LIMIT) || 600,
  standardHeaders: true,
  legacyHeaders: false,
});
app.use('/api/deliveryflow/qa-queue', qaQueueLimiter, require('./routes/deliveryflow-qa-queue'));

// Consultant KPIs and Pentest QA feedback for DeliveryFlow (routes/deliveryflow-pt-management.js):
//   /api/deliveryflow/pt-management/*  — PT Management only (DeliveryFlow enforces who):
//                                       QA leaderboard, a consultant's stats, QA feedback results
//   /api/deliveryflow/qa-feedback/pending — a QA reviewer's own forms still to fill in
// Ahead of the request log: the feedback answers that pass through are confidential and
// must not be logged.
const ptManagement = require('./routes/deliveryflow-pt-management');
app.use('/api/deliveryflow/pt-management', qaQueueLimiter, ptManagement.management);
app.use('/api/deliveryflow/qa-feedback', qaQueueLimiter, ptManagement.reviewer);

app.get('/api/deliveryflow/requests', apiLimiter, requireApiKey, listRequests);
app.use('/api/deliveryflow', logDeliveryFlowRequests, apiLimiter);
app.use('/api/deliveryflow', require('./routes/deliveryflow'));

// SFE-portal → break.services callbacks for DeliveryFlow engagements (X-API-Key:
// BREAK_SERVICES_API_KEY, as on /clickup/*). Same five paths and bodies as the
// /clickup/* actions; each is forwarded to DeliveryFlow (DELIVERYFLOW_EVENTS_URL)
// instead of written to a ClickUp task:
//   POST /api/deliveryflow/schedule-task       — booked dates / report deadline; also
//                                                renames a report created without a
//                                                start date
//   POST /api/deliveryflow/test-files-uploaded — client uploaded their test files
//   POST /api/deliveryflow/finalised-auth-form — signed form's Drive link
//   POST /api/deliveryflow/merged-auth-form    — merged form link
//   POST /api/deliveryflow/extra-urls          — Free Black Box scoped extra URLs
//                                                (Slack alert + DeliveryFlow)
//   POST /api/deliveryflow/link-auth-form      — a PM linked an engagement to a form
//                                                in the portal: push the form link
//                                                to DeliveryFlow
// Auth is per route in both routers, so they can share the prefix.
app.use('/api/deliveryflow', require('./routes/deliveryflow-portal'));

// SFE-portal → break.services: merge duplicate Plextrac clients (X-API-Key:
// BREAK_SERVICES_API_KEY). Every report of both clients is backed up to Drive first;
// the removed client's reports are then moved (.ptrac export → import) and the client
// deleted — see pipeline/client-merge.js and routes/client-merge.js.
//   GET  /api/plextrac/clients?q=…              client list for the picker
//   GET  /api/plextrac/client-merges/preview    what a merge would do
//   POST /api/plextrac/client-merges            start one (runs in the background)
//   GET  /api/plextrac/client-merges[/:mergeId] progress and history
// Its own limiter: the portal polls a running merge's progress, which must not eat
// into the budget its /clickup and /api/deliveryflow calls share.
const clientMergeLimiter = rateLimit({ windowMs: 60 * 1000, max: 120, standardHeaders: true, legacyHeaders: false });
app.use('/api/plextrac', clientMergeLimiter, require('./routes/client-merge'));

// SFE-portal → the AI QA's runs and edits (the portal's "QA Edits" page): list runs,
// read one, revert an edit or a whole run, start a run — see routes/qa-edits.js.
app.use('/api/qa-edits', clientMergeLimiter, require('./routes/qa-edits'));
// The weekly backup of the whole tenant (pipeline/plextrac-backup.js), for the portal's
// Scheduling page:
//   GET  /api/plextrac/backups/status           last run, run in progress, next run
app.use('/api/plextrac', clientMergeLimiter, require('./routes/plextrac-backup'));

// Plextrac access for a signed auth form's contacts (routes/plextrac-client-users.js,
// pipeline/plextrac-client-users.js) — sent by the SFE portal on submission
// (X-API-Key: BREAK_SERVICES_API_KEY; PLEXTRAC_CLIENT_ACCESS switches it on):
//   POST /api/plextrac/client-users   create missing users, authorise them on the client as Client
app.use('/api/plextrac', apiLimiter, require('./routes/plextrac-client-users'));

// PMs connecting their own Gmail for the report email (routes/report-email.js,
// lib/gmail-oauth.js). From the SFE portal's Gmail page (X-API-Key:
// BREAK_SERVICES_API_KEY; the portal limits it to its PMs and admins):
//   GET    /api/report-email/connection?portalUserId=…
//   POST   /api/report-email/connect      → Google's consent screen URL
//   DELETE /api/report-email/connection?portalUserId=…
// and the browser's return from Google's consent screen (single-use state, no key):
//   GET    /report-email/oauth/callback   → back to the portal's Gmail page
const reportEmailRoutes = require('./routes/report-email');
app.use('/api/report-email', apiLimiter, reportEmailRoutes.portal);
app.use('/report-email', webhookLimiter, reportEmailRoutes.callback);

// Manual repair endpoints for missed or mis-mapped automations (X-API-Key:
// AVAILABILITY_API_KEY). Unlike the /jobs/* triggers below these answer
// synchronously with what they did — see routes/task-admin.js.
//   GET  /tasks/:taskId — which pipeline handles a task and which report it drives
//   POST /tasks/replay  — { taskId, force?, adopt? } process a task as if its
//                         taskCreated webhook had just arrived
//   POST /tasks/remap   — { fromTaskId, toTaskId } move a report's automations onto
//                         a different ClickUp task (duplicates)
app.use('/tasks', apiLimiter, require('./routes/task-admin'));

// Manual trigger for the daily auth-form check (also runs on a 14:00 cron below).
// Requires the X-API-Key header (AVAILABILITY_API_KEY) and is rate-limited. Always
// responds with a blank 200 and discloses nothing; the check runs fire-and-forget
// with its outcome written to the logs.
app.post('/jobs/auth-form-check', apiLimiter, requireApiKey, (req, res) => {
  res.status(200).end();
  runAuthFormCheck().catch(err => log.error('Auth-form check failed', { reason: err.message }));
});

// Manual trigger for the auth-form reconcile (also runs on a 5-minute cron below).
// Requires the X-API-Key header and is rate-limited. Re-scans the space and strikes
// through any listed task that's since been actioned.
app.post('/jobs/auth-form-reconcile', apiLimiter, requireApiKey, (req, res) => {
  res.status(200).end();
  reconcileAuthFormMessage().catch(err => log.error('Auth-form reconcile failed', { reason: err.message }));
});

// Manual trigger for the weekly reports-due check (also runs on the optional cron
// below if REPORTS_DUE_CRON is set). Requires the X-API-Key header and is
// rate-limited. Posts the "Missed SLA / Week Commencing" report to Slack. Always
// responds with a blank 200; the outcome goes to the logs.
app.post('/jobs/reports-due', apiLimiter, requireApiKey, (req, res) => {
  res.status(200).end();
  runReportsDueCheck().catch(err => log.error('Reports-due check failed', { reason: err.message }));
});

// Manual trigger for the start-date watcher (also runs on the 8-hour cron below).
// Re-checks every Plextrac report created without a ClickUp start date and renames
// it once a start date appears. Requires the X-API-Key header and is rate-limited;
// always responds with a blank 200, with the outcome written to the logs.
app.post('/jobs/start-date-watch', apiLimiter, requireApiKey, (req, res) => {
  res.status(200).end();
  runStartDateWatch().catch(err => log.error('Start-date watch failed', { reason: err.message }));
});

// One-shot backfill for the QA queue (the /reportqueue Slack commands). Walks the
// whole Plextrac tenant and seeds any report currently in first- or second-round QA,
// for reports that were already in QA before the webhook-driven queue existed.
// Requires the X-API-Key header, is rate-limited, responds with a blank 200, and runs
// fire-and-forget with the scanned/seeded counts written to the logs. Idempotent —
// safe to re-run.
app.post('/jobs/qa-queue-seed', apiLimiter, requireApiKey, (req, res) => {
  res.status(200).end();
  seedQaQueue().catch(err => log.error('QA queue seed failed', { reason: err.message }));
});

// Manual trigger for the weekly Plextrac backup (also runs on PLEXTRAC_BACKUP_CRON,
// Fridays 22:00 UK time by default). Requires the X-API-Key header and is rate-limited.
// Responds with a blank 200; the run takes hours, so its outcome goes to the logs, Slack
// and the portal's Scheduling page. A run already in progress is left alone.
app.post('/jobs/plextrac-backup', apiLimiter, requireApiKey, (req, res) => {
  res.status(200).end();
  require('./pipeline/plextrac-backup').runBackup({ kind: 'manual', requestedBy: 'POST /jobs/plextrac-backup' })
    .catch(err => log.error('Plextrac backup failed', { reason: err.message }));
});

// Run the weekly Plextrac user audit now (pipeline/plextrac-user-audit.js) — read-only;
// findings go to Slack and the logs. Requires the X-API-Key header and is rate-limited.
app.post('/jobs/plextrac-user-audit', apiLimiter, requireApiKey, (req, res) => {
  res.status(202).json({ ok: true });
  require('./pipeline/plextrac-user-audit').runUserAudit();
});

// Make (or remake) the report email for a report that's already been released —
// pipeline/report-email.js. For when the release found no email chain and one has
// since been sent or fixed, or a draft was deleted by mistake. Body:
//   { "reportId": 277397777, "force": false }
// force=true makes a new draft even if one was made before. Requires the X-API-Key
// header and is rate-limited; answers 202 at once, and the outcome goes to the release
// thread in Slack and the logs, like a release's own.
app.post('/jobs/report-email', apiLimiter, requireApiKey, (req, res) => {
  const reportId = Number(req.body?.reportId);
  if (!Number.isInteger(reportId) || reportId <= 0) {
    return res.status(400).json({ error: 'reportId (the Plextrac report id) is required' });
  }
  res.status(202).json({ ok: true, reportId });
  require('./pipeline/report-email').rerunReportEmail({ reportId, force: req.body?.force === true })
    .catch(err => log.error('Report email re-run failed', { reason: err.message, report_id: reportId }));
});

// Auth-form check at 14:00 on working days (Mon–Fri; server timezone unless
// AUTH_FORM_CHECK_TZ set). Override the schedule with AUTH_FORM_CHECK_CRON.
const AUTH_FORM_CHECK_CRON = process.env.AUTH_FORM_CHECK_CRON || '0 14 * * 1-5';
const AUTH_FORM_CHECK_TZ = process.env.AUTH_FORM_CHECK_TZ || 'Europe/London';
cron.schedule(AUTH_FORM_CHECK_CRON, () => {
  console.log('[cron] Triggering daily auth-form check…');
  runAuthFormCheck().catch(err => log.error('Auth-form check failed', { reason: err.message }));
}, { timezone: AUTH_FORM_CHECK_TZ });

// Every 5 minutes on working days (Mon–Fri), reconcile the posted message: strike
// through actioned tasks, add newly-qualifying ones, and post the first message if
// the 14:00 run had nothing. Override with AUTH_FORM_RECONCILE_CRON.
const AUTH_FORM_RECONCILE_CRON = process.env.AUTH_FORM_RECONCILE_CRON || '*/5 * * * 1-5';
cron.schedule(AUTH_FORM_RECONCILE_CRON, () => {
  reconcileAuthFormMessage().catch(err => log.error('Auth-form reconcile failed', { reason: err.message }));
}, { timezone: AUTH_FORM_CHECK_TZ });

// Weekly reports-due check — Mondays at 06:00 by default. Override with
// REPORTS_DUE_CRON (standard cron) or set it blank to disable the schedule and
// run manually via POST /jobs/reports-due.
const REPORTS_DUE_CRON = process.env.REPORTS_DUE_CRON ?? '0 6 * * 1';
const REPORTS_DUE_TZ = process.env.REPORTS_DUE_TZ || 'Europe/London';
if (REPORTS_DUE_CRON) {
  cron.schedule(REPORTS_DUE_CRON, () => {
    console.log('[cron] Triggering weekly reports-due check…');
    runReportsDueCheck().catch(err => log.error('Reports-due check failed', { reason: err.message }));
  }, { timezone: REPORTS_DUE_TZ });
}

// Every 8 hours, re-check reports created without a ClickUp start date and rename
// them once a start date is set. Override the schedule with START_DATE_WATCH_CRON
// (standard cron) or set it blank to disable and run manually via
// POST /jobs/start-date-watch.
const START_DATE_WATCH_CRON = process.env.START_DATE_WATCH_CRON ?? '0 */8 * * *';
const START_DATE_WATCH_TZ = process.env.START_DATE_WATCH_TZ || 'Europe/London';
if (START_DATE_WATCH_CRON) {
  cron.schedule(START_DATE_WATCH_CRON, () => {
    console.log('[cron] Triggering start-date watch…');
    runStartDateWatch().catch(err => log.error('Start-date watch failed', { reason: err.message }));
  }, { timezone: START_DATE_WATCH_TZ });
}

// Weekly read-only audit of every Plextrac user (pipeline/plextrac-user-audit.js):
// non-Cognisys users with a non-client role, more than one client, or the Default Group
// are posted to PLEXTRAC_USER_AUDIT_CHANNEL. Mondays 07:00 UK by default; override with
// PLEXTRAC_USER_AUDIT_SCHEDULE (cron syntax) or set it blank to turn the schedule off.
const PLEXTRAC_USER_AUDIT_SCHEDULE = process.env.PLEXTRAC_USER_AUDIT_SCHEDULE ?? '0 7 * * 1';
if (PLEXTRAC_USER_AUDIT_SCHEDULE) {
  cron.schedule(PLEXTRAC_USER_AUDIT_SCHEDULE, () => {
    require('./pipeline/plextrac-user-audit').runUserAudit();
  }, { timezone: process.env.PLEXTRAC_USER_AUDIT_TZ || 'Europe/London' });
}

app.listen(PORT, async () => {
  console.log(`Server listening on port ${PORT}`);
  try {
    await validateToken();
    log.info('ClickUp API token validated successfully', {});
  } catch (err) {
    log.error('ClickUp API token validation failed — requests will be rejected', { reason: err.message });
  }
  // Warm + schedule the availability cache that backs /schedule/pentest.
  startAvailabilityCache();

  // Count every client's reports now (~1-2 min in the background), so the SFE merge
  // picker has its report counts ready rather than counting on its first visit.
  require('./lib/plextrac-report-counts').refreshAll();

  // The weekly Plextrac backup: schedule it, and pick up a run the restart interrupted.
  require('./pipeline/plextrac-backup').startSchedule();

  // A client merge still "running" died with the previous process — say so on its record.
  require('./lib/client-merge-store').markInterrupted()
    .then((n) => { if (n) log.warn('Client merges interrupted by the restart — check them before re-running', { count: n }); })
    .catch((err) => log.error('Could not check for interrupted client merges', { reason: err.message }));

  // Which client documents a release will make (their .env switches)...
  log.info('Client documents on release', Object.fromEntries(
    CLIENT_DOCUMENTS.map((doc) => [doc.key, `${isDocumentEnabled(doc) ? 'on' : 'OFF'} (${doc.enabledBy})`]),
  ));

  // The report email on release (pipeline/report-email.js): in the mailbox of the PM who
  // sent the client's onboarding email, off, drafted or auto-sent as that PM chose in the
  // SFE portal — unless REPORT_EMAIL_MODE overrides them all ("off" or "draft").
  // Which PMs have connected their Gmail is in the database, so it's logged once that answers.
  // Auto-sent emails wait in Drafts for their hold; this checks every minute for due ones
  // (and sends any that came due while the service was down).
  {
    const reportEmail = require('./pipeline/report-email');
    const reportEmailMode = reportEmail.mode();
    reportEmail.startScheduledSends();
    const gmailConnectable = require('./lib/gmail-oauth').isConfigured();
    require('./lib/gmail-connections').mailboxes()
      .then(({ usable, broken }) => log.info('Report email on release', {
        mode: reportEmailMode === 'pm' ? "each PM's choice" : `${reportEmailMode} for everyone`, switch: 'REPORT_EMAIL_MODE',
        connected: usable.join(', ') || '(none)', needs_reconnecting: broken.join(', ') || '(none)',
      }))
      .catch((err) => log.error('Report email: could not read the Gmail connections', { reason: err.message }));
    if (!gmailConnectable) {
      log.warn('Report email: PMs can\'t connect Gmail yet — set GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET and REPORT_EMAIL_TOKEN_KEY', {});
    }
  }

  // ...and can they be rendered to PDF here? Said once, at startup, so a missing
  // `npm run setup:renderer` shows in the console before a release hits it.
  const renderer = await checkRenderer();
  if (renderer.ok) {
    log.info('PDF renderer ready', { python: renderer.python, jinja2: renderer.jinja2, weasyprint: renderer.weasyprint });
  } else {
    log.error('PDF renderer NOT ready — client documents will fail on release until fixed', {
      python: renderer.python, reason: renderer.error,
    });
  }
});
