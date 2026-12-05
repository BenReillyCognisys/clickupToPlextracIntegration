// The parts of a Plextrac report the automated QA may edit ("targets"), and how each is
// read from and written back to Plextrac.
//
//   narrative     every Executive Summary narrative: report.exec_summary.custom_fields[i].text
//                 (Overview, Executive Summary, Scope, Issue Matrix, Roadmap, ...)
//   finding       each finding's description and recommendations - nothing else on a
//                 finding is ever written (severity, CVSS, status, assets, tags, technical
//                 details and references are copied back exactly as Plextrac sent them)
//   custom_field  the report's "Report Title" custom field (Details tab) - only for the
//                 testing-type check
//
// Screenshots are swapped for short tokens (⟦IMG:3⟧) before the text goes to Claude
// and swapped back on write, so the model never sees (or pays for) base64 images and
// can't damage them: an edit that drops or changes a token is rejected.

const crypto = require('crypto');

const FINDING_FIELDS = ['description', 'recommendations'];
const EDITABLE_CUSTOM_FIELDS = ['Report Title'];

const IMG_RE = /<img\b[^>]*>/gi;

function tokeniseImages(html) {
  const images = [];
  const text = String(html ?? '').replace(IMG_RE, (tag) => {
    images.push(tag);
    return `⟦IMG:${images.length}⟧`;
  });
  return { text, images };
}

function restoreImages(text, images) {
  return String(text).replace(/⟦IMG:(\d+)⟧/g, (m, n) => images[Number(n) - 1] ?? m);
}

const hash = (s) => crypto.createHash('sha256').update(String(s ?? '')).digest('hex').slice(0, 16);

const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

function narrativesOf(report) {
  const es = report?.exec_summary;
  return Array.isArray(es?.custom_fields) ? es.custom_fields : [];
}

function customFieldsOf(report) {
  for (const key of ['custom_field', 'custom_fields']) {
    if (Array.isArray(report?.[key])) return { key, list: report[key] };
  }
  return { key: 'custom_field', list: [] };
}

const findingIdOf = (f) => f?.flaw_id ?? f?.id;

function narrativeKey(section, i) {
  return `narrative:${section?.id || section?.cuid || `${i}:${norm(section?.label)}`}`;
}

/**
 * Every editable target in the report, with its text as Claude sees it.
 * @returns {Array<{key, kind, label, field, findingId?, findingTitle?, severity?, raw, text, images}>}
 */
function readTargets(report, findings = []) {
  const out = [];
  narrativesOf(report).forEach((section, i) => {
    const raw = typeof section?.text === 'string' ? section.text : '';
    const { text, images } = tokeniseImages(raw);
    out.push({
      key: narrativeKey(section, i), kind: 'narrative', label: String(section?.label || `Section ${i + 1}`).trim(),
      field: 'text', index: i, raw, text, images,
    });
  });
  for (const f of findings) {
    for (const field of FINDING_FIELDS) {
      const raw = typeof f?.[field] === 'string' ? f[field] : '';
      if (!raw.trim()) continue;
      const { text, images } = tokeniseImages(raw);
      out.push({
        key: `finding:${findingIdOf(f)}:${field}`, kind: 'finding', label: `${f.title} — ${field}`,
        field, findingId: findingIdOf(f), findingTitle: f.title, severity: f.severity, raw, text, images,
      });
    }
  }
  const { list } = customFieldsOf(report);
  list.forEach((cf, i) => {
    const label = String(cf?.label ?? '').trim();
    if (!EDITABLE_CUSTOM_FIELDS.some((l) => norm(l) === norm(label))) return;
    const raw = typeof cf?.value === 'string' ? cf.value : '';
    out.push({
      key: `custom:${norm(label)}`, kind: 'custom_field', label, field: 'value', index: i, raw, text: raw, images: [],
    });
  });
  return out;
}

// The current value of a target in a freshly fetched report / finding.
function currentValue(target, { report, finding }) {
  if (target.kind === 'narrative') {
    const list = narrativesOf(report);
    const i = list.findIndex((s, j) => narrativeKey(s, j) === target.key);
    return i === -1 ? undefined : list[i].text;
  }
  if (target.kind === 'finding') return finding?.[target.field];
  const { list } = customFieldsOf(report);
  return list.find((cf) => norm(cf?.label) === norm(target.label))?.value;
}

// A copy of the report with the given narrative / custom-field values replaced.
// `values` maps target key → new raw HTML. Only exec_summary and the custom-field list
// are returned (the PUT replaces just those).
function reportPayload(report, targets, values) {
  const payload = {};
  const narratives = narrativesOf(report);
  if (targets.some((t) => t.kind === 'narrative')) {
    payload.exec_summary = {
      ...report.exec_summary,
      custom_fields: narratives.map((s, j) => {
        const key = narrativeKey(s, j);
        return key in values ? { ...s, text: values[key] } : s;
      }),
    };
  }
  if (targets.some((t) => t.kind === 'custom_field')) {
    const { key, list } = customFieldsOf(report);
    payload[key] = list.map((cf) => {
      const t = targets.find((x) => x.kind === 'custom_field' && norm(x.label) === norm(cf?.label));
      return t && t.key in values ? { ...cf, value: values[t.key] } : cf;
    });
  }
  return payload;
}

module.exports = {
  FINDING_FIELDS, EDITABLE_CUSTOM_FIELDS, readTargets, currentValue, reportPayload, tokeniseImages,
  restoreImages, hash, narrativeKey, narrativesOf, customFieldsOf, findingIdOf, norm,
};
