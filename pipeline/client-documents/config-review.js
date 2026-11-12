// The Configuration Review Report (e.g. a CIS AWS benchmark review): made on demand
// from the CLI (scripts/config-review-report.js), never on release.
//
//   1. Plextrac data   the report, the client and every finding's full record, fetched
//                      fresh and addressed by clientId AND reportId (./index)
//   2. Template        a reduced copy (./data, detail 'key-points': each finding's title,
//                      severity, status and description, nothing more) plus the
//                      Overall Security Posture → cognisys-config-review.j2 → PDF
//
// The posture comes from the finding counts (data.postureFromSummary) unless one is
// set by hand (--posture).

const api = require('../../lib/plextrac-api');
const renderer = require('../../lib/pdf-renderer');
const { isPublished } = require('../../lib/plextrac-report-counts');
const { reportVersion } = require('../report-reexport');
const { safeFilename, looksLikePdf } = require('../report-export');
const { loadReportData, loadFullFindings, summariseWarnings } = require('./index');
const data = require('./data');

const DOCUMENT = {
  key: 'config-review',
  name: 'Config Management Report',
  template: 'cognisys-config-review.j2',
};

const FILENAME_SUFFIX = 'Executive Summary Report';

// Consultants sometimes log the good things they saw as an Informational finding
// ("Good Security Best Practices Observed", "Positive Observations", ...). That is not
// a finding: this report leaves it out of the Key Points, the counts and the posture.
// Only Informational findings are dropped, and only when the title is positive and
// says something was seen ("observed", "in place", ...) with no negative word in it.
// So "Best Practice Recommendations" and "Good practice not followed" are kept.
// A title LABELLED as one ("Good Practice: No Cleartext Traffic Observed ...",
// "Positive Observation - ...") is always dropped, whatever follows the label: what
// comes after it describes the good thing, and often reads negatively ("No ...").
const LABEL = /^\s*(good|best|positive)(\s+security)?(\s+best)?\s+(practices?|observations?)(\s+observed)?\s*[:\-–—]/i;
const POSITIVE = /\b(good|best|positive|strong|effective|sound)\b/i;
const SEEN = /\b(observ\w*|noted|identified|found|confirmed|verified|in place|implemented|findings?)\b/i;
const NEGATIVE = new RegExp('\\b(not|no|non|lack\\w*|missing|absent|without|insufficient|inadequate|poor|weak\\w*'
  + '|disabled|recommend\\w*|deviat\\w*|gaps?|issues?|improve\\w*|fail\\w*|misconfig\\w*|risks?|vulnerab\\w*'
  + '|concerns?|deficien\\w*|exceptions?)\\b', 'i');

function isGoodPracticeFinding(f) {
  if (String(f?.severity ?? '').trim().toLowerCase() !== 'informational') return false;
  if (LABEL.test(String(f?.title ?? ''))) return true;
  const title = String(f?.title ?? '').replace(/[-_/]+/g, ' ');
  return POSITIVE.test(title) && SEEN.test(title) && !NEGATIVE.test(title);
}

/**
 * @param {object} args
 * @param {number|string} args.clientId
 * @param {number|string} args.reportId
 * @param {Date}   [args.exportedAt=new Date()]  the issue date on the cover and in 1.1
 * @param {string|null} [args.posture]  a data.POSTURES key; null = from the counts
 * @param {'pdf'|'html'} [args.output='pdf']
 * @returns {Promise<{ok: boolean, buffer?: Buffer, filename?: string, warnings?: string[],
 *   posture?: object, summary?: object, dropped?: string[], report?: string, client?: string,
 *   error?: string}>}  `dropped`: the titles of the good-practice findings left out
 *   (isGoodPracticeFinding).
 *   Rejects only when the Plextrac data can't be loaded or the posture is unknown.
 */
async function generateConfigReview({ clientId, reportId, exportedAt = new Date(), posture = null, output = 'pdf' }) {
  if (posture && !data.parsePosture(posture)) {
    throw new Error(`unknown posture "${posture}" - use one of: ${data.POSTURES.map((p) => p.key).join(', ')}`);
  }
  const loaded = await loadReportData({ clientId, reportId });
  const dropped = loaded.findings.filter(isGoodPracticeFinding).map((f) => f.title);
  const kept = loaded.findings.filter((f) => !isGoodPracticeFinding(f));
  // The list endpoint has no descriptions; the Key Points table needs each finding's.
  const findings = await loadFullFindings({ clientId, reportId, findings: kept });
  const context = data.templateContext({
    ...loaded, findings, exportedAt, detail: 'key-points', posture: true, postureOverride: posture,
  });

  const rendered = await renderer.renderTemplates([{ id: DOCUMENT.key, template: DOCUMENT.template, context, output }]);
  const r = rendered.get(DOCUMENT.key) || { ok: false, error: 'renderer returned no result' };
  const version = coverVersion(loaded.report);
  const about = {
    posture: context.REPORT_INFO.security_posture,
    summary: context.FINDING_SUMMARY,
    dropped,
    report: loaded.report.name,
    client: loaded.clientRecord?.name,
  };
  if (r.ok && output === 'pdf' && !looksLikePdf(r.buffer)) return { ...about, ok: false, error: 'renderer output is not a PDF' };
  if (!r.ok) return { ...about, ok: false, error: `Rendering failed: ${r.error}` };
  return {
    ...about,
    ok: true,
    buffer: r.buffer,
    warnings: summariseWarnings(r.warnings),
    version,
    filename: configReviewFilename(loaded.report.name, output, version),
  };
}

// The version the cover prints: the report's Version field ("v1.2", "Version 1.2" and
// "1.2" all read as 1.2), or the template's REPORT_VERSION, 1.0, when it is blank.
const DEFAULT_VERSION = '1.0';
const coverVersion = (report) => reportVersion(report) || DEFAULT_VERSION;

// "AWS Cloud Benchmark New Ireland | October 2026", version 1.0
//   -> "AWS Cloud Benchmark New Ireland - October 2026 Executive Summary Report v1.0.pdf"
// The full report Name, with "|" (which Windows rejects in a filename) shown as "-",
// then the version printed on the cover.
function configReviewFilename(reportName, format = 'pdf', version = DEFAULT_VERSION) {
  const name = safeFilename(String(reportName ?? '').replace(/\s*\|\s*/g, ' - '), 'Report');
  return `${name} ${FILENAME_SUFFIX} v${version || DEFAULT_VERSION}.${format}`;
}

// ── Every Published report on a client ────────────────────────────────────────
// scripts/export-client-config-reviews.js: the report above for each of a client's
// Published reports, one at a time. Drafts, reports in QA and Approved reports are
// skipped. The status is read from the client's report list and checked against the
// report record when the list doesn't carry it.

const rowsOf = (res) => (Array.isArray(res) ? res : (res?.data || []));
const rowId = (row) => (Array.isArray(row?.data) ? row.data[0] : (row?.id ?? row?.report_id));
const rowName = (row) => String(Array.isArray(row?.data) ? (row.data[1] ?? '') : (row?.name ?? ''));
const rowStatus = (row) => (Array.isArray(row?.data) ? row.data[3] : row?.status);

/**
 * The client's reports, each with its status and whether it is Published.
 * @returns {Promise<{client: string, reports: Array<{reportId, name: string, status: string, published: boolean}>}>}
 */
async function clientReports(clientId) {
  const [clientRecord, rows] = await Promise.all([api.getClient(clientId), api.listClientReports(clientId)]);
  if (!clientRecord || typeof clientRecord !== 'object') throw new Error(`Plextrac returned no client ${clientId}`);
  const reports = await Promise.all(rowsOf(rows).map(async (row) => {
    let status = rowStatus(row);
    if (status == null || status === '') status = (await api.getReport(clientId, rowId(row)))?.status;
    status = String(status ?? '').trim();
    return { reportId: rowId(row), name: rowName(row), status, published: isPublished(status) };
  }));
  return { client: String(clientRecord.name ?? ''), reports: reports.filter((r) => r.reportId != null) };
}

/**
 * Makes the Configuration Review Report for every Published report on a client, one
 * after another. A report that fails is reported and the rest carry on.
 *
 * @param {object} args
 * @param {number|string} args.clientId
 * @param {Date}   [args.exportedAt=new Date()]
 * @param {'pdf'|'html'} [args.output='pdf']
 * @param {(made: object, report: object) => void|Promise<void>} [args.onReport]
 *   called as each report is made (or fails), with generateConfigReview's result
 * @returns {Promise<{client: string, reports: Array, made: Array}>}  `reports` is every
 *   report on the client with its status; `made` one result per Published report.
 */
async function exportClientConfigReviews({ clientId, exportedAt = new Date(), output = 'pdf', onReport = () => {} }) {
  const { client, reports } = await clientReports(clientId);
  const made = [];
  for (const report of reports.filter((r) => r.published)) {
    let r;
    try {
      r = await generateConfigReview({ clientId, reportId: report.reportId, exportedAt, output });
    } catch (err) {
      r = { ok: false, error: err.message };
    }
    const entry = { ...r, reportId: report.reportId, name: report.name };
    made.push(entry);
    await onReport(entry, report);
  }
  return { client, reports, made };
}

module.exports = {
  DOCUMENT, generateConfigReview, configReviewFilename, isGoodPracticeFinding,
  clientReports, exportClientConfigReviews,
};
