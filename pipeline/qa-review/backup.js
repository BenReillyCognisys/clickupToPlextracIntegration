// The full backup taken before QA writes anything to a report: the report's .ptrac
// (restore with Plextrac → Reports → Import Report) and a JSON snapshot of the report
// and every finding exactly as Plextrac returned them, in Drive under
//
//   <QA_BACKUP_DRIVE_FOLDER_ID>/QA backups/<Client (id)>/<Report (id)>/
//     2026-12-05 14-30-05 first-round before QA.ptrac
//     2026-12-05 14-30-05 first-round before QA snapshot.json
//
// Every file is MD5-checked against what Drive stored. If the backup can't be made,
// QA makes no edits (the caller downgrades the run to report-only).

const api = require('../../lib/plextrac-api');
const { folderUnder, uploadVerified, clientFolderName, reportFolderName, JSON_MIME } = require('../report-backup');
const drive = require('../../lib/google-drive');

const TZ = process.env.GOOGLE_DRIVE_REPORTS_TZ || 'Europe/London';

function stamp(date) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(date).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}-${p.minute}-${p.second}`;
}

function backupFolderId() {
  // The same Drive folder as the nightly Plextrac backups (pipeline/plextrac-backup.js),
  // default included, unless QA's backups are sent elsewhere.
  return process.env.QA_BACKUP_DRIVE_FOLDER_ID || process.env.PLEXTRAC_BACKUP_DRIVE_FOLDER_ID || '1B9zPyVhLH7AvFdnHFIK-37v8M06COy5V';
}

/**
 * @returns {Promise<{ok: boolean, url?: string, folder_id?: string, files?: Array, error?: string}>}
 */
async function backupBeforeEdit({ clientId, clientName, reportId, reportName, snapshot, round, at = new Date() }) {
  const root = backupFolderId();
  if (!root) return { ok: false, error: 'no backup folder is configured (QA_BACKUP_DRIVE_FOLDER_ID)' };
  try {
    const qa = await folderUnder(root, 'QA backups');
    const clientFolder = await folderUnder(qa, clientFolderName({ id: clientId, name: clientName }));
    const folderId = await folderUnder(clientFolder, reportFolderName({ id: reportId, name: reportName }));
    const base = `${stamp(at)} ${round} before QA`;
    const { buffer } = await api.exportReportPtrac(clientId, reportId);
    const files = [];
    files.push(await uploadVerified({ buffer, filename: `${base}.ptrac`, mimeType: 'application/octet-stream', folderId }));
    files.push(await uploadVerified({
      buffer: Buffer.from(JSON.stringify(snapshot)), filename: `${base} snapshot.json`, mimeType: JSON_MIME, folderId,
    }));
    return { ok: true, url: drive.driveFolderUrl(folderId), folder_id: folderId, files: files.map(({ name, file_id, url, size }) => ({ name, file_id, url, size })) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

module.exports = { backupBeforeEdit, stamp };
