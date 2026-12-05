// Plextrac data for the client-facing documents: what the templates are given.
//
// The templates receive a REDUCED copy of the report. Only the keys in REPORT_KEYS /
// CLIENT_KEYS are passed through, and what each finding carries depends on the
// document (its `findings` setting in config/client-documents.js):
//
//   summary (default)  FINDING_KEYS - title, severity and status, enough for the letter
//                      of attestation to count the open ones. The executive summary and the letter
//                      are client-facing summaries, so the finding write-ups never
//                      reach their renderer at all.
//   key-points         KEY_POINT_FINDING_KEYS - the summary keys plus each finding's
//                      description, for the configuration review report's Key Points
//                      table. No technical details, recommendations or evidence.
//   full               FULL_FINDING_KEYS - the write-up as well (description, technical
//                      details, recommendations, references, CVSS score, affected
//                      assets), for the full report. Nothing else: no comments,
//                      assignees, ticket links or exhibits, and each affected asset
//                      is cut down to its name and ports (ASSET_KEYS).
//
// Removing the data here, rather than relying on the template not to print it, means
// a later template edit (or DEBUG_CONTEXT, which dumps the whole context into the PDF)
// cannot leak it. A template that needs another field has to be given it here,
// deliberately.
//
// Everything else - narratives, custom fields - is read by the templates themselves,
// from the shapes Plextrac supplies (see their _lookup macros).

const { variableValues, fillDeep } = require('../../lib/plextrac-variables');

const REPORT_KEYS = [
  'name', 'start_date', 'end_date', 'tags',
  'custom_field', 'custom_fields', 'fields',
  'exec_summary', 'executive_summary',
];
const CLIENT_KEYS = ['name', 'tags', 'custom_field', 'custom_fields', 'fields'];
const FINDING_KEYS = ['title', 'severity', 'status'];
const KEY_POINT_FINDING_KEYS = [...FINDING_KEYS, 'description'];
const FULL_FINDING_KEYS = [
  'flaw_id', 'title', 'severity', 'status', 'description', 'recommendations', 'references',
  'fields', 'risk_score', 'affected_assets', 'tags',
];
const ASSET_KEYS = ['asset', 'name', 'ports'];
const PORT_KEYS = ['number', 'protocol', 'service'];

const SEVERITIES = ['critical', 'high', 'medium', 'low', 'informational'];

const TZ = process.env.GOOGLE_DRIVE_REPORTS_TZ || 'Europe/London';

// "09-26-2026 14:30" — the export_datetime_us shape the templates read the issue date
// from (month first, as Plextrac supplies it): the exec summary's cover date and the
// letter's "(MONTH YEAR)".
function exportDatetimeUs(date, tz = TZ) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(date);
  const v = (type) => parts.find((p) => p.type === type)?.value;
  return `${v('month')}-${v('day')}-${v('year')} ${v('hour')}:${v('minute')}`;
}

// "21 October 2026" - the letter of attestation's issue date (retest letters), in UK time.
function issueDateLong(date, tz = TZ) {
  return new Intl.DateTimeFormat('en-GB', { timeZone: tz, day: 'numeric', month: 'long', year: 'numeric' }).format(date);
}

// The report's start date in the same shape, for the letter's "(MONTH YEAR)" - or
// undefined when Plextrac has none or it won't parse, and the letter falls back to the
// issue date. Read in UK time: a date-only ClickUp start is UK midnight, which in BST is
// 23:00 the day before in UTC (1 September is 2026-08-31T23:00Z).
function startDateUs(value, tz = TZ) {
  if (value === null || value === undefined || String(value).trim() === '') return undefined;
  const date = new Date(/^\d+$/.test(String(value).trim()) ? Number(value) : value);
  return Number.isNaN(date.getTime()) ? undefined : exportDatetimeUs(date, tz);
}

// When the testing took place, by month (Cognisys reports give months, not days), from
// the report's start and end dates in UK time - for the letter's introduction:
//   "during November 2026", "between November and December 2026",
//   "between December 2025 and January 2026"
// undefined without a readable start date (the letter then uses its (MONTH YEAR)).
function testingMonths(start, end, tz = TZ) {
  const read = (v) => {
    if (v === null || v === undefined || String(v).trim() === '') return null;
    const d = new Date(/^\d+$/.test(String(v).trim()) ? Number(v) : v);
    if (Number.isNaN(d.getTime())) return null;
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: tz, month: 'long', year: 'numeric' })
      .formatToParts(d).map((p) => [p.type, p.value]));
    return { month: parts.month, year: parts.year, key: `${parts.year}-${String(d.getUTCMonth()).padStart(2, '0')}`, time: d.getTime() };
  };
  const a = read(start);
  if (!a) return undefined;
  const b = read(end);
  if (!b || b.time < a.time || (a.month === b.month && a.year === b.year)) return `during ${a.month} ${a.year}`;
  if (a.year !== b.year) return `between ${a.month} ${a.year} and ${b.month} ${b.year}`;
  return `between ${a.month} and ${b.month} ${b.year}`;
}

// listReportFindings answers with an array or { data: [...] } depending on version,
// and each finding is either an object or — what this instance returns — a list row:
//   { id, doc_id, data: [flaw_id, severity, title, status, ...] }
// (positions confirmed against live reports, Sept 2026). Rows are turned into
// { flaw_id, severity, title, status } so everything downstream reads one shape.
//
// Every finding is kept, whatever its draft/published visibility: the release runs
// when the report is Published, which is what publishes its findings, and filtering
// on visibility would risk an empty report if the two ever arrived out of order.
function normaliseFindings(raw) {
  const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.data) ? raw.data : []);
  return list.map((f) => (Array.isArray(f?.data)
    ? { flaw_id: f.data[0], severity: f.data[1], title: f.data[2], status: f.data[3] }
    : f));
}

const severityOf = (f) => String(f?.severity ?? '').trim().toLowerCase();

// Most severe first, as the report reads; Plextrac's own order is kept within a
// severity. Unknown severities go last.
function bySeverity(findings) {
  const rank = (f) => { const i = SEVERITIES.indexOf(severityOf(f)); return i === -1 ? SEVERITIES.length : i; };
  return findings.map((f, i) => [f, i]).sort(([a, i], [b, j]) => rank(a) - rank(b) || i - j).map(([f]) => f);
}

// The FINDING_SUMMARY shape the templates read: { critical: { total }, ..., totals: { total_reported } }.
function findingSummary(findings) {
  const summary = Object.fromEntries(SEVERITIES.map((s) => [s, { total: 0 }]));
  for (const f of findings) if (summary[severityOf(f)]) summary[severityOf(f)].total += 1;
  summary.totals = { total_reported: findings.length };
  return summary;
}

// The configuration review report's "Overall Security Posture", best first. `key` is
// what the CLI takes (--posture), `label` what the report prints.
const POSTURES = [
  { key: 'strong', label: 'Strong' },
  { key: 'moderate', label: 'Moderate' },
  { key: 'requires-attention', label: 'Requires Attention' },
  { key: 'weak', label: 'Weak' },
];

// "Requires Attention", "requires_attention", " WEAK " → the POSTURES entry, or null.
function parsePosture(value) {
  const key = String(value ?? '').trim().toLowerCase().replace(/[\s_]+/g, '-');
  return POSTURES.find((p) => p.key === key) || null;
}

// The posture the finding counts point to, from a FINDING_SUMMARY: any Critical is
// Weak, else any High is Requires Attention, else any Medium is Moderate, else Strong
// (Low and Informational only, or nothing found).
function postureFromSummary(summary) {
  const n = (sev) => summary?.[sev]?.total || 0;
  if (n('critical')) return POSTURES[3];
  if (n('high')) return POSTURES[2];
  if (n('medium')) return POSTURES[1];
  return POSTURES[0];
}

// Characters no font can draw: C0 controls other than tab and newlines, DEL, and the
// C1 block (U+0080-U+009F), raw or as numeric references (&#8; &#x84;). WeasyPrint
// prints each as a box and logs a warning per character. C1 is almost always
// Windows-1252 punctuation that was read as Latin-1 somewhere on the way into
// Plextrac (U+0092 for ’, U+0096 for –), so it is mapped back the way browsers map
// &#146;; the five positions Windows-1252 leaves undefined, and the C0 controls, go.
const CP1252 = {
  0x80: '€', 0x82: '‚', 0x83: 'ƒ', 0x84: '„', 0x85: '…', 0x86: '†', 0x87: '‡', 0x88: 'ˆ', 0x89: '‰',
  0x8a: 'Š', 0x8b: '‹', 0x8c: 'Œ', 0x8e: 'Ž', 0x91: '‘', 0x92: '’', 0x93: '“', 0x94: '”', 0x95: '•',
  0x96: '–', 0x97: '—', 0x98: '˜', 0x99: '™', 0x9a: 'š', 0x9b: '›', 0x9c: 'œ', 0x9e: 'ž', 0x9f: 'Ÿ',
};
const UNPRINTABLE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]|&#(?:x0*([0-9a-f]{1,2})|0*(\d{1,3}));/gi;

function printable(value) {
  if (typeof value === 'string') {
    return value.replace(UNPRINTABLE, (match, hex, dec) => {
      const code = hex !== undefined ? parseInt(hex, 16) : (dec !== undefined ? Number(dec) : match.charCodeAt(0));
      const unprintable = code < 0x20 ? ![0x09, 0x0a, 0x0d].includes(code) : code >= 0x7f && code <= 0x9f;
      if (!unprintable) return match; // an ordinary reference such as &#39;
      return CP1252[code] ?? '';
    });
  }
  if (Array.isArray(value)) return value.map(printable);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, printable(v)]));
  }
  return value;
}

const pick = (obj, keys) => Object.fromEntries(
  keys.filter((k) => obj?.[k] !== undefined).map((k) => [k, structuredClone(obj[k])]),
);

// Plextrac's affected assets are a map of asset id -> asset record, and each record
// also carries every OTHER finding on that asset. Only the asset's name and its ports
// go to the template.
function reduceAssets(assets) {
  if (!assets || typeof assets !== 'object') return undefined;
  const reduceAsset = (a) => {
    if (!a || typeof a !== 'object') return a;
    const out = pick(a, ASSET_KEYS);
    if (out.ports && typeof out.ports === 'object' && !Array.isArray(out.ports)) {
      out.ports = Object.fromEntries(Object.entries(out.ports).map(([id, port]) => [id,
        port && typeof port === 'object' ? pick(port, PORT_KEYS) : port]));
    }
    return out;
  };
  return Array.isArray(assets)
    ? assets.map(reduceAsset)
    : Object.fromEntries(Object.entries(assets).map(([id, a]) => [id, reduceAsset(a)]));
}

// A full finding cut down to what the full report prints.
function reduceFullFinding(f) {
  const out = pick(f, FULL_FINDING_KEYS);
  if (out.affected_assets !== undefined) out.affected_assets = reduceAssets(out.affected_assets);
  return out;
}

/**
 * The variables a client-document template is rendered with — the names Plextrac's
 * own export uses, so the templates run unchanged.
 *
 * @param {object} args
 * @param {object} args.report        the Plextrac report (reduced to REPORT_KEYS here)
 * @param {object} args.clientRecord  the Plextrac client (reduced to CLIENT_KEYS here)
 * @param {Array}  args.findings      normalised list rows ('summary') or full finding
 *                                    records ('full')
 * @param {Date}   args.exportedAt    the release's export time (issue date)
 * @param {Date|null} [args.documentDate]  the date the documents carry instead
 *                                    (scripts/regenerate-pdfs.js: end date + 7 days)
 * @param {'summary'|'key-points'|'full'} [args.detail='summary']  how much of each
 *                                    finding to pass: FINDING_KEYS,
 *                                    KEY_POINT_FINDING_KEYS or FULL_FINDING_KEYS
 * @param {object|null} [args.retest] the letter of attestation's retest details
 *                                    (./retest templateRetest); the letter is the
 *                                    retest version when they are set
 * @param {boolean} [args.posture=false]  the configuration review report: add
 *                                    REPORT_INFO.security_posture, worked out from the
 *                                    finding counts (postureFromSummary)
 * @param {string|null} [args.postureOverride]  a POSTURES key set by hand (--posture),
 *                                    used instead of the counts
 */
function templateContext({
  report, clientRecord, findings, exportedAt, detail = 'summary', retest = null,
  posture = false, postureOverride = null, approvedCleanResult = false, documentDate = null,
}) {
  const REPORT_INFO = pick(report, REPORT_KEYS);
  const dated = documentDate || exportedAt;
  REPORT_INFO.export_datetime_us = exportDatetimeUs(dated);
  REPORT_INFO.issue_date = issueDateLong(dated);
  if (retest) REPORT_INFO.retest = retest;
  // A person approved the letter's "did not identify any security issues" wording
  // (release check → Approve clean-result letter).
  if (approvedCleanResult) REPORT_INFO.approved_clean_result = true;
  const startUs = startDateUs(report?.start_date);
  if (startUs) REPORT_INFO.start_date_us = startUs;
  const months = testingMonths(report?.start_date, report?.end_date);
  if (months) REPORT_INFO.testing_months = months;
  const included = bySeverity(findings);
  const FINDING_SUMMARY = findingSummary(included);

  if (posture || postureOverride) {
    const set = postureOverride ? parsePosture(postureOverride) : null;
    if (postureOverride && !set) throw new Error(`unknown security posture "${postureOverride}"`);
    const chosen = set || postureFromSummary(FINDING_SUMMARY);
    REPORT_INFO.security_posture = { key: chosen.key, label: chosen.label, source: set ? 'set' : 'counts' };
  }

  const reduce = {
    full: reduceFullFinding,
    'key-points': (f) => pick(f, KEY_POINT_FINDING_KEYS),
  }[detail] || ((f) => pick(f, FINDING_KEYS));

  // Plextrac's %%VARIABLES%% in the narratives and write-ups, filled as Plextrac's own
  // exporter did (lib/plextrac-variables). Any it can't fill stay, for the release check.
  const vars = variableValues({ report, clientName: clientRecord?.name });
  for (const k of ['exec_summary', 'executive_summary']) {
    if (REPORT_INFO[k] !== undefined) REPORT_INFO[k] = fillDeep(REPORT_INFO[k], vars);
  }

  return printable({
    REPORT_INFO,
    CLIENT_INFO: pick(clientRecord, CLIENT_KEYS),
    FINDINGS: included.map(reduce).map((f) => fillDeep(f, vars)),
    FINDING_SUMMARY,
  });
}

module.exports = {
  testingMonths,
  REPORT_KEYS,
  CLIENT_KEYS,
  FINDING_KEYS,
  KEY_POINT_FINDING_KEYS,
  FULL_FINDING_KEYS,
  POSTURES,
  parsePosture,
  postureFromSummary,
  exportDatetimeUs,
  issueDateLong,
  startDateUs,
  normaliseFindings,
  bySeverity,
  findingSummary,
  reduceFullFinding,
  printable,
  templateContext,
};
