// Deterministic guards on every edit the AI proposes. The prompt asks for the same
// things, but these are what actually enforce them: an edit that fails any guard is
// rejected (recorded, posted to Slack, never written), whatever the model said.
//
//   located      `before` must be a verbatim span of the field (exactly once, or every
//                occurrence for name/typo/template fixes where that's reversible)
//   category     each category may only touch the targets it is meant for
//   markup       no new tags or attributes; tags may only be removed with whole
//                template remnants; the field's tags must stay balanced
//   screenshots  every ⟦IMG:n⟧ token survives
//   variables    every %%VARIABLE%% survives (the renderer fills them in)
//   provider     "Cognisys" (config/protected-names) is never removed or renamed
//   technical    IPs, URLs, hostnames, CVEs, version numbers, ports and code/evidence
//                blocks survive unchanged
//   severity     a finding's prose may only gain severity words that match its own
//                severity (an edit can bring "high-risk" down to the real "Medium", never
//                talk a finding down or up)
//   size         a rewording can't quietly drop most of a passage

const { placeholdersPreserved } = require('../../lib/placeholders');
const { namesPreserved } = require('../../lib/protected-names');
const PROTECTED_NAMES = require('../../config/protected-names');
const { severityKey } = require('../../lib/issue-counts');

// Narratives that are Cognisys standard text: only remnants, client names and typos are
// corrected there (QA_STANDARD_SECTIONS overrides the list).
const normLabel = (s) => String(s ?? '').trim().toLowerCase().replace(/s+/g, ' ');
const STANDARD_SECTIONS = (process.env.QA_STANDARD_SECTIONS || 'Methodology,Disclaimer,Confidentiality Notice,Limitation,Limitations')
  .split(',').map(normLabel).filter(Boolean);
const STANDARD_SECTION_EDITS = ['template_remnant', 'client_name', 'typo'];

const CATEGORIES = {
  template_remnant: { kinds: ['narrative', 'finding'], replaceAll: true, mayRemoveTags: true },
  client_name: { kinds: ['narrative', 'finding'], replaceAll: true },
  count: { kinds: ['narrative'] },
  consistency: { kinds: ['narrative', 'finding'] },
  typo: { kinds: ['narrative', 'finding'], replaceAll: true },
  incomplete_sentence: { kinds: ['narrative', 'finding'] },
  wording: { kinds: ['narrative', 'finding'] },
  report_title: { kinds: ['custom_field'] },
};

const TECH_PATTERNS = [
  /\b\d{1,3}(?:\.\d{1,3}){3}(?:\/\d{1,2})?\b/g, // IPv4 / CIDR
  /\b(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{1,4}\b/gi, // IPv6
  /\bhttps?:\/\/[^\s<>"']+/gi, // URLs
  /\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:com|net|org|io|co|uk|gov|edu|app|dev|cloud|local|internal|corp|lan|ai|eu|de|fr|nl|ie|us|info|biz|tech|online|site|xyz|me|ly|tv|be|ch|se|no|dk|fi|es|it|pl|au|ca|nz|in|sg|hk|za|aws|azure|amazonaws|azurewebsites|windows)\b/gi, // hostnames
  /\bCVE-\d{4}-\d{4,}\b/gi,
  /\b(?:CWE|CAPEC)-\d+\b/gi,
  /\bv?\d+\.\d+(?:\.\d+){0,3}\b/g, // versions
  /\bports?\s+\d{1,5}\b/gi,
  /:\d{2,5}\b/g,
  /<code\b[\s\S]*?<\/code>/gi,
  /<pre\b[\s\S]*?<\/pre>/gi,
];

const IMG_TOKEN = /⟦IMG:\d+⟧/g;
const TAG = /<\/?[a-z][a-z0-9]*\b[^>]*>/gi;
const SEVERITY_WORD = /\b(critical|high|medium|low|informational)(?=[-\s]*(?:risk|severity|rated|impact|priority|issue|finding|vulnerabilit))/gi;

function count(list) {
  const m = new Map();
  for (const x of list) m.set(x, (m.get(x) || 0) + 1);
  return m;
}

// Every token in `before` must appear at least as often in `after`.
function tokensSurvive(before, after, patterns, { caseless = true } = {}) {
  for (const re of patterns) {
    const norm = (s) => (caseless ? s.toLowerCase() : s);
    const b = count((before.match(re) || []).map(norm));
    const a = count((after.match(re) || []).map(norm));
    for (const [tok, n] of b) if ((a.get(tok) || 0) < n) return tok;
  }
  return null;
}

// Tags of after must be a sub-multiset of before's (no new tags or attributes).
function tagsAllowed(before, after, mayRemove) {
  const b = count(before.match(TAG) || []);
  const a = count(after.match(TAG) || []);
  for (const [tag, n] of a) if ((b.get(tag) || 0) < n) return `adds markup ${tag}`;
  if (!mayRemove) {
    for (const [tag, n] of b) if ((a.get(tag) || 0) !== n) return `removes markup ${tag}`;
  }
  return null;
}

// Every element opened in the field is closed (void elements aside).
const VOID = new Set(['br', 'img', 'hr', 'input', 'meta', 'link', 'col', 'wbr', 'source']);
function balanced(html) {
  const depth = new Map();
  for (const m of html.matchAll(/<(\/?)([a-z][a-z0-9]*)\b[^>]*?(\/?)>/gi)) {
    const name = m[2].toLowerCase();
    if (VOID.has(name) || m[3]) continue;
    depth.set(name, (depth.get(name) || 0) + (m[1] ? -1 : 1));
    if (depth.get(name) < 0) return false;
  }
  return [...depth.values()].every((d) => d === 0);
}

function occurrences(text, span) {
  if (!span) return 0;
  let n = 0;
  for (let i = text.indexOf(span); i !== -1; i = text.indexOf(span, i + span.length)) n += 1;
  return n;
}

/**
 * Checks one proposed edit against the field's current text.
 *
 * @param {object} args
 * @param {object} args.target   from targets.readTargets
 * @param {string} args.text     the field's current (tokenised) text
 * @param {{before, after, category}} args.edit
 * @returns {{ok: true, text: string, replaceAll: boolean} | {ok: false, reason: string}}
 */
function checkEdit({ target, text, edit }) {
  const { before, after, category } = edit;
  const rule = CATEGORIES[category];
  if (!rule) return { ok: false, reason: `unknown edit category "${category}"` };
  if (!rule.kinds.includes(target.kind)) return { ok: false, reason: `a ${category} edit is not allowed on ${target.kind === 'custom_field' ? 'a custom field' : `a ${target.kind}`}` };
  if (typeof before !== 'string' || typeof after !== 'string' || !before) return { ok: false, reason: 'empty edit' };
  if (before === after) return { ok: false, reason: 'no change' };
  if (target.kind === 'narrative' && STANDARD_SECTIONS.includes(normLabel(target.label)) && !STANDARD_SECTION_EDITS.includes(category)) {
    return { ok: false, reason: `"${target.label}" is standard text: only template remnants, client names and typos are corrected there` };
  }

  const n = occurrences(text, before);
  if (n === 0) return { ok: false, reason: 'the text to change was not found verbatim in the field' };
  let replaceAll = false;
  if (n > 1) {
    // Replacing every occurrence is only reversible when the new text isn't already there.
    if (!rule.replaceAll || occurrences(text, after) > 0) {
      return { ok: false, reason: `the text to change appears ${n} times, so which one is meant is unclear` };
    }
    replaceAll = true;
  }

  if (target.kind === 'custom_field' && /[<>]/.test(after)) return { ok: false, reason: 'markup in a custom field' };

  const imgLost = tokensSurvive(before, after, [IMG_TOKEN], { caseless: false });
  if (imgLost) return { ok: false, reason: `it would remove a screenshot (${imgLost})` };

  const tagProblem = tagsAllowed(before, after, rule.mayRemoveTags);
  if (tagProblem) return { ok: false, reason: `it ${tagProblem}` };

  if (!placeholdersPreserved(before, after)) return { ok: false, reason: 'it would alter a %%VARIABLE%%' };
  if (!namesPreserved(before, after, PROTECTED_NAMES)) return { ok: false, reason: 'it would change the testing provider\'s name (Cognisys)' };

  if (category !== 'template_remnant') {
    const lost = tokensSurvive(before, after, TECH_PATTERNS);
    if (lost) return { ok: false, reason: `it would change or drop technical detail "${lost.slice(0, 80)}"` };
  }

  if (target.kind === 'finding') {
    const own = severityKey(target.severity);
    const added = count((after.match(SEVERITY_WORD) || []).map((w) => w.toLowerCase()));
    const had = count((before.match(SEVERITY_WORD) || []).map((w) => w.toLowerCase()));
    for (const [w, k] of added) {
      if (k > (had.get(w) || 0) && severityKey(w) !== own) {
        return { ok: false, reason: `it would describe this ${target.severity || 'unrated'} finding as ${w}` };
      }
    }
  }

  if (['wording', 'consistency', 'incomplete_sentence'].includes(category)) {
    const plain = (s) => s.replace(TAG, '').trim().length;
    if (plain(after) < plain(before) * 0.5) return { ok: false, reason: 'it would remove more than half of the passage' };
  }

  const next = replaceAll ? text.split(before).join(after) : text.replace(before, () => after);
  if (!balanced(next) && balanced(text)) return { ok: false, reason: 'it would leave the field\'s markup unbalanced' };
  return { ok: true, text: next, replaceAll };
}

module.exports = { checkEdit, CATEGORIES, balanced, occurrences, tokensSurvive, TECH_PATTERNS, STANDARD_SECTIONS };
