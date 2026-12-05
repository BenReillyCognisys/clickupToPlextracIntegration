// Plextrac's %%VARIABLES%% (%%CLIENT_SHORTNAME%%, %%Author_01%%, ...). Plextrac's own
// exporter filled them in; our templates render the narratives as written, so they are
// filled here, from the report's custom fields and the client record, before rendering.
//
//   %%CLIENT_NAME%%        the Plextrac client's name
//   %%CLIENT_FULLNAME%%    the "Client Full Name" custom field, else the client's name
//   %%CLIENT_SHORTNAME%%   the "Client Acronym" custom field, else the client's name
//   %%REPORT_NAME%%        the report's name
//   %%REPORT_START_DATE%%  / %%REPORT_END_DATE%%   "17 August 2026"
//   %%TEAM_NAME%%          the "Team Name" custom field
//   %%Author_01%%          "Author 1"; %%Author_01_Title%% / _Email → "Author 1 Title" / "Author 1 Email"
//   anything else          a custom field whose label matches it (CLIENT_ACRONYM → "Client Acronym")
//
// A variable with no value is left as it is, so the release check sees it and holds
// the document rather than printing a blank.

const PATTERN = /%%([A-Za-z0-9_ ]+?)%%/g;
const TZ = process.env.GOOGLE_DRIVE_REPORTS_TZ || 'Europe/London';

const key = (s) => String(s ?? '').replace(/[\s_]+/g, ' ').trim().toLowerCase();

function customFields(report) {
  const list = Array.isArray(report?.custom_field) ? report.custom_field
    : (Array.isArray(report?.custom_fields) ? report.custom_fields : []);
  const out = new Map();
  for (const f of list) {
    const label = f?.label ?? f?.key;
    const value = typeof f?.value === 'string' ? f.value.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim() : '';
    if (label && value) out.set(key(label), value);
  }
  return out;
}

function longDate(value) {
  if (value === null || value === undefined || String(value).trim() === '') return null;
  const d = new Date(/^\d+$/.test(String(value).trim()) ? Number(value) : value);
  if (Number.isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat('en-GB', { timeZone: TZ, day: 'numeric', month: 'long', year: 'numeric' }).format(d);
}

/** The value of every variable this report can fill: Map of lower-case name → text. */
function variableValues({ report, clientName }) {
  const cf = customFields(report);
  const vals = new Map();
  const set = (name, value) => { if (value) vals.set(key(name), String(value)); };
  set('CLIENT_NAME', clientName);
  set('CLIENT_FULLNAME', cf.get('client full name') || clientName);
  set('CLIENT_FULL_NAME', cf.get('client full name') || clientName);
  set('CLIENT_SHORTNAME', cf.get('client acronym') || clientName);
  set('CLIENT_SHORT_NAME', cf.get('client acronym') || clientName);
  set('REPORT_NAME', report?.name);
  set('REPORT_START_DATE', longDate(report?.start_date));
  set('REPORT_END_DATE', longDate(report?.end_date));
  for (const [label, value] of cf) set(label, value);
  return vals;
}

// Author_01 → "author 1", Author_01_Title → "author 1 title"
function lookupName(name) {
  const m = /^author[_ ]?0*(\d+)(?:[_ ](title|email))?$/i.exec(name.trim());
  if (m) return key(`author ${m[1]}${m[2] ? ` ${m[2]}` : ''}`);
  return key(name);
}

const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Fills every variable it can in an HTML string; the rest stay as written. */
function fillVariables(html, values) {
  if (typeof html !== 'string' || !html.includes('%%')) return html;
  return html.replace(PATTERN, (m, name) => {
    const v = values.get(lookupName(name));
    return v ? escapeHtml(v) : m;
  });
}

// Recursively fills every string in a value (narratives, finding write-ups).
function fillDeep(value, values) {
  if (typeof value === 'string') return fillVariables(value, values);
  if (Array.isArray(value)) return value.map((v) => fillDeep(v, values));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fillDeep(v, values)]));
  }
  return value;
}

/** The variables in some HTML that this report can't fill. */
function unfilledVariables(html, values) {
  const out = new Set();
  for (const m of String(html ?? '').matchAll(PATTERN)) if (!values.get(lookupName(m[1]))) out.add(m[0]);
  return [...out];
}

module.exports = { variableValues, fillVariables, fillDeep, unfilledVariables, PATTERN };
