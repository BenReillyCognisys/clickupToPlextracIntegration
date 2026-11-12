// Everything filed when a report is released, in one place:
//
//   Drive: <reports folder>/<NNN. Month YYYY>/<Client>/
//            Full-Pentest-Report-Tech-Details <timestamp>.pdf
//            Executive Summary Report <timestamp>.pdf
//            Letter of Attestation <timestamp>.pdf
//   Plextrac: the same three on the report's Artifacts tab
//
// All three are made here from Plextrac's data and the templates in
// jinja2-export-templates/ (pipeline/client-documents, config/client-documents.js);
// pipeline/report-export.js decides the Drive folder and the filename timestamp.
//
// Guarantees against filing into the wrong place:
//   * The release's details (client, report, export time) are captured once, frozen,
//     and passed to every step. Nothing is read from shared state mid-flight.
//   * Its filename timestamp is claimed within the client folder, so two of a client's
//     reports released in the same second get distinct names, and uploads never
//     overwrite a same-named file.
//   * The Drive folder is resolved ONCE, before anything is uploaded, and that one id
//     is handed to every upload. No step looks the folder up for itself.
//   * Runs for the same report are serialised (per-report lock): a webhook delivered
//     twice, or a quick re-release, waits for the first run to finish rather than
//     interleaving with it. Different reports still run side by side.
//   * Folder creation itself is serialised per parent folder (lib/google-drive), so
//     two releases for one client can't create two client folders.
//
// Speed: each document renders in its own renderer process as soon as its data is in
// (the summary documents don't wait for the full report's screenshots), and is
// uploaded to Drive and Plextrac, side by side, the moment it's made.
//
// Best-effort, like the export before it: failures are logged and reported in the
// release announcement's Slack thread, and never thrown — the release has happened
// whatever we manage to file. Success is silent in Slack.
//
// Console (PM2) trail — every line starts "Release export" and carries report_id, so
// one release can be followed even when several run at once:
//   Release export STARTED                        client, report, ids, Plextrac link
//   Release export: Drive folder ready            "003. September 2026/Acme Corp"
//   Release export: <document> rendered                    size (full report: screenshots)
//   Release export: <document> uploaded to Drive           file, folder, Drive link
//   Release export: <document> uploaded to Plextrac        client, report, Plextrac link
//   Release export FINISHED                       time taken, files filed, problems
// Failures are ERROR lines in the same format ("... FAILED"), and a run with problems
// finishes with a WARN "FINISHED WITH PROBLEMS" line.

const reportExport = require('./report-export');
const clientDocuments = require('./client-documents');
const { withTaskLock } = require('../lib/task-lock');
const log = require('../lib/logger');

const PLEXTRAC_BASE = `https://${process.env.PLEXTRAC_INSTANCE || 'cognisys.plextrac.com'}`;
const plextracReportUrl = (clientId, reportId) => `${PLEXTRAC_BASE}/client/${clientId}/report/${reportId}`;

/**
 * @param {object} args
 * @param {number|string} args.clientId
 * @param {number|string} args.reportId
 * @param {string} args.clientName   canonical client name (client folder, prompts)
 * @param {string} args.reportName
 * @param {string} [args.channel]    release announcement channel — problems go there
 * @param {string} [args.threadTs]   its thread anchor
 * @param {string|null} [args.version]  added to every filename ("... version 1.2.pdf") -
 *                                   manual re-exports (pipeline/report-reexport.js)
 * @param {string} [args.reason='release']  what made the files, for the Plextrac artifact description
 * @param {boolean} [args.drive=true]  false = file on Plextrac only, not in Drive
 * @returns {Promise<{summary: object, problems: string[]}>}
 */
async function runReleaseExports({
  clientId, reportId, clientName, reportName, channel, threadTs,
  version = null, reason = 'release', drive = true,
}) {
  return withTaskLock(`release-exports:${reportId}`, async () => {
    const startedAt = new Date();
    const problems = [];
    const filed = { drive: 0, plextrac: 0 };
    // Which Plextrac report this is, on the lines that name where things went.
    const project = {
      client: clientName, report: reportName, client_id: clientId, report_id: reportId,
      plextrac: plextracReportUrl(clientId, reportId),
    };

    log.info('Release export STARTED', project);

    try {
      // 1. Where this release's files go — resolved once, used by every upload below.
      let folderId = null;
      if (!drive) {
        log.info('Release export: Drive filing skipped — asked for Plextrac only', { report_id: reportId });
      } else if (reportExport.isConfigured()) {
        try {
          folderId = await reportExport.resolveReleaseFolder({ clientName, exportedAt: startedAt });
          log.info('Release export: Drive folder ready', {
            report_id: reportId, folder: reportExport.releaseFolderPath({ clientName, exportedAt: startedAt }), folder_id: folderId,
          });
        } catch (err) {
          log.error('Release export: Drive folder FAILED — nothing will be filed in Drive', { report_id: reportId, reason: err.message });
          problems.push(`Could not create the Drive folder, so nothing was filed in Drive: ${err.message}`);
        }
      } else {
        log.warn('Release export: Drive filing skipped — GOOGLE_DRIVE_REPORTS_FOLDER_ID is not set', { report_id: reportId });
      }

      // The release's details, frozen. exportedAt is the time every file is named
      // with — claimed in the folder, so another of this client's reports released in
      // the same second can't produce the same filenames (report-export.claimFileTime).
      const job = Object.freeze({
        clientId, reportId, clientName, reportName,
        exportedAt: folderId ? reportExport.claimFileTime(folderId, startedAt) : startedAt,
      });

      // 2. Make the documents: the full report, the executive summary, the letter —
      // each rendering on its own as soon as its data is in.
      const documents = await clientDocuments.startClientDocuments({ ...job, version }).catch((err) => {
        log.error('Release export: documents FAILED', { report_id: reportId, reason: err.message });
        problems.push(`The report documents could not be generated: ${err.message}`);
        return [];
      });

      // 3. File each document the moment it's made, all into the one folder.
      const folder = reportExport.releaseFolderPath({ clientName, exportedAt: startedAt });
      await Promise.all(documents.map(async (pending) => {
        const document = await pending;
        const name = document.doc.name;
        if (!document.ok) {
          log.error(`Release export: ${name} FAILED`, { report_id: reportId, reason: document.error });
          problems.push(`${name}: ${document.error}`);
          return;
        }
        log.info(`Release export: ${name} rendered`, {
          report_id: reportId, size: reportExport.formatSize(document.buffer.length),
          ...(document.screenshots ? { screenshots: `${document.screenshots.inlined} printed, ${document.screenshots.missing} missing` } : {}),
        });
        // Made, but with something a person should check before it goes to the client.
        for (const notice of document.notices || []) {
          log.warn(`Release export: ${name} needs checking`, { report_id: reportId, reason: notice });
          problems.push(`${name}: ${notice}`);
        }

        const published = await clientDocuments.publishClientDocument({
          document, folderId, clientId: job.clientId, reportId: job.reportId, reason,
        });
        if (published.driveFile) {
          filed.drive++;
          log.info(`Release export: ${name} uploaded to Drive`, {
            report_id: reportId, file: published.driveFile.name, folder, drive: published.driveFile.url,
          });
        }
        if (published.artifactId) {
          filed.plextrac++;
          log.info(`Release export: ${name} uploaded to Plextrac`, {
            ...project, file: document.filename, artifact_id: published.artifactId,
          });
        }
        for (const e of published.errors) {
          log.error(`Release export: ${name} upload FAILED`, { report_id: reportId, reason: e });
          problems.push(`${name}: ${e}`);
        }
      }));
    } catch (err) {
      // Anything unexpected — still reported, never thrown into the webhook.
      log.error('Release export: FAILED unexpectedly', { report_id: reportId, reason: err.message });
      problems.push(`Release exports failed: ${err.message}`);
    }

    const summary = {
      report_id: reportId, client: clientName, report: reportName,
      took: `${((Date.now() - startedAt.getTime()) / 1000).toFixed(1)}s`,
      drive_files: filed.drive, plextrac_artifacts: filed.plextrac,
    };
    if (problems.length) {
      log.warn('Release export FINISHED WITH PROBLEMS', { ...summary, problems: problems.length });
    } else {
      log.info('Release export FINISHED', summary);
    }

    if (problems.length) {
      await reportExport.postToThread(channel, threadTs,
        ':warning: Some release documents need doing by hand:\n'
        + problems.map((p) => `• ${p}`).join('\n'));
    }
    return { summary, problems };
  });
}

module.exports = { runReleaseExports };
