// Manual re-export of a released report's documents (scripts/reexport-report.js).
//
// Does what the release does for its files (pipeline/release-exports.js): the full
// report, executive summary and letter of attestation are made from Plextrac's live
// data, filed in Drive under <NNN. Month YYYY>/<Client>/ and uploaded to the report's
// Artifacts tab. The only difference is the filename, which also carries the report's
// version, read from its "Version" custom field:
//
//   Executive Summary Report 2026-10-16 18-21-57 version 1.2.pdf
//
// Nothing else that a release does happens. There is no release announcement and no
// report email: those belong to pipeline/qa-released.js, which this never calls.
// runReleaseExports is given no Slack channel, so its problem notice is not posted
// either. Problems are returned to the caller and logged to the console.

const api = require('../lib/plextrac-api');
const fields = require('./qa-review/report-fields');
const { versionLabel } = require('./report-export');
const { runReleaseExports } = require('./release-exports');

// "<clientId> <reportId>", or a Plextrac report URL: .../client/39283/report/277397777
// (any trailing path or query, such as /readout or ?tab=, is ignored).
function parseReportRef(args) {
  if (args.length === 1) {
    const m = /\/client\/(\d+)\/report\/(\d+)/.exec(args[0]);
    if (m) return { clientId: m[1], reportId: m[2] };
  }
  if (args.length === 2 && args.every((a) => /^\d+$/.test(a))) {
    return { clientId: args[0], reportId: args[1] };
  }
  return null;
}

// The template's _key: "Report Title" → "report_title".
const fieldKey = (label) => String(label ?? '').replace(/ /g, '_').replace(/[()/:]/g, '').toLowerCase();

/**
 * The report's version, as its cover prints it, read the way the templates' _lookup
 * reads "Version": a `version` key on the report, `fields.version.value`, or a
 * { label, value } entry in fields / custom_fields / custom_field. Null when unset.
 */
function reportVersion(report) {
  if (!report || typeof report !== 'object') return null;
  const key = 'version';
  const candidates = [report[key]];
  if (report.fields && typeof report.fields === 'object' && !Array.isArray(report.fields)) {
    candidates.push(report.fields[key]?.value);
  }
  for (const bag of [report.fields, report.custom_fields, report.custom_field]) {
    if (!Array.isArray(bag)) continue;
    for (const f of bag) {
      if (f && fieldKey(f.label || f.key) === key) candidates.push(f.value || f.text);
    }
  }
  for (const value of candidates) {
    const v = typeof value === 'string' || typeof value === 'number' ? versionLabel(value) : null;
    if (v) return v;
  }
  return null;
}

/**
 * Loads what a re-export needs to know before anything is made: the client and report
 * names and the version. `version` overrides the report's own Version field.
 * Throws if the report can't be loaded, belongs to another client, or has no version
 * (unless `requireVersion` is false: the files are then named as a release names them).
 */
async function prepareReexport({ clientId, reportId, version: override = null, requireVersion = true }) {
  const [report, clientRecord] = await Promise.all([
    api.getReport(clientId, reportId),
    api.getClient(clientId),
  ]);
  if (!report || typeof report !== 'object') throw new Error(`Plextrac returned no report ${reportId}`);
  if (report.client_id != null && String(report.client_id) !== String(clientId)) {
    throw new Error(`report ${reportId} belongs to client ${report.client_id}, not ${clientId}`);
  }

  const fromReport = reportVersion(report);
  const version = override != null ? versionLabel(override) : fromReport;
  if (!version && (requireVersion || override != null)) {
    throw new Error(override != null
      ? `--version "${override}" is not a usable version`
      : 'the report has no Version set. Fill in its Version field in Plextrac, or pass --version');
  }

  return {
    clientId: String(clientId),
    reportId: String(reportId),
    clientName: fields.clientNameFromRecord(clientRecord, `Client ${clientId}`),
    reportName: report.name || `Report ${reportId}`,
    version: version || null,
    versionSource: override != null ? 'set' : version ? 'report' : 'none',
  };
}

/**
 * Makes and files the documents for a prepared re-export (prepareReexport), with the
 * version in every filename. `drive: false` uploads to Plextrac only.
 * Resolves to runReleaseExports' { summary, problems }. Never posts to Slack or emails.
 */
async function runReexport(prepared, { drive = true, documentDate = null } = {}) {
  return runReleaseExports({
    clientId: prepared.clientId,
    reportId: prepared.reportId,
    clientName: prepared.clientName,
    reportName: prepared.reportName,
    version: prepared.version,
    reason: `manual re-export (version ${prepared.version})`,
    drive,
    documentDate,
    // No channel or thread: nothing is posted to Slack.
    channel: null,
    threadTs: null,
  });
}

module.exports = { parseReportRef, reportVersion, prepareReexport, runReexport };
