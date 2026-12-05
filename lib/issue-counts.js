// Issue counts: what the findings list says, and what a piece of text claims.
//
// The findings list is the truth (every finding counts, Draft and Closed included, on
// every document). Text is checked against it: the narratives during QA, and the
// rendered documents at release. Parsing prose is best effort, so a mismatch found here
// is evidence for the AI reviewer to confirm, except where the text is a table
// (the Issue Matrix), which is read exactly.

const SEVERITIES = ['critical', 'high', 'medium', 'low', 'informational'];

const WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen',
  'twenty', 'twenty-one', 'twenty-two', 'twenty-three', 'twenty-four', 'twenty-five', 'twenty-six',
  'twenty-seven', 'twenty-eight', 'twenty-nine', 'thirty'];
const NUMBER_ONLY = `(\\d{1,3}|${[...WORDS].sort((a, b) => b.length - a.length).join('|')})`;
// Severity mentions also read "a"/"an"/"a single" as 1 ("a Medium-severity issue").
const NUMBER = `(\\d{1,3}|${[...WORDS].sort((a, b) => b.length - a.length).join('|')}|a single|an?|single)`;

function toNumber(word) {
  const w = String(word).toLowerCase().trim();
  if (/^\d+$/.test(w)) return Number(w);
  if (w === 'a' || w === 'an' || w === 'single' || w === 'a single') return 1;
  const i = WORDS.indexOf(w);
  return i === -1 ? null : i;
}

function severityKey(value) {
  const s = String(value ?? '').trim().toLowerCase();
  if (s === 'info' || s === 'informational' || s === 'information') return 'informational';
  return SEVERITIES.includes(s) ? s : null;
}

/** Counts from the findings list: { total, critical, high, medium, low, informational }. */
function findingCounts(findings = []) {
  const out = { total: 0, critical: 0, high: 0, medium: 0, low: 0, informational: 0, unknown: 0 };
  for (const f of findings) {
    out.total += 1;
    const k = severityKey(f?.severity);
    if (k) out[k] += 1; else out.unknown += 1;
  }
  return out;
}

// HTML → text, one line per block, entities decoded.
function htmlToText(html) {
  return String(html ?? '')
    .replace(/<\s*(br|\/p|\/li|\/tr|\/h[1-6]|\/div)[^>]*>/gi, '\n')
    .replace(/<\/t[dh]\s*>/gi, ' | ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&rsquo;|&lsquo;/g, "'")
    .split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
}

const SEV_WORD = '(critical|high|medium|low|info(?:rmational)?)';
const ISSUE_NOUN = '(?:security\\s+)?(?:issues?|findings?|vulnerabilit(?:y|ies)|weakness(?:es)?|observations?)';

/**
 * Counts a piece of prose claims. Returns { totals: [{n, quote}], severities: [{severity, n, quote}] }.
 *   "Twelve issues were identified in total"      total 12
 *   "identified a total of 11 issues"              total 11
 *   "nine of Low risk and three Informational"     low 9, informational 3
 *   "3 Low-severity and one Informational finding" low 3, informational 1
 */
function statedCounts(text) {
  const t = String(text ?? '');
  const totals = [];
  const severities = [];
  const add = (list, item) => { if (item.n != null) list.push(item); };

  const totalPatterns = [
    new RegExp(`\\b(?:a\\s+total\\s+of|total\\s+of|in\\s+total,?)\\s+${NUMBER_ONLY}\\s+${ISSUE_NOUN}`, 'gi'),
    new RegExp(`\\b${NUMBER_ONLY}\\s+${ISSUE_NOUN}\\s+(?:were|was|have\\s+been|has\\s+been)\\s+(?:identified|found|discovered|raised|reported|observed)(?:\\s+in\\s+total)?`, 'gi'),
    new RegExp(`\\b(?:identified|found|discovered|raised|reported)\\s+${NUMBER_ONLY}\\s+${ISSUE_NOUN}`, 'gi'),
  ];
  const seen = new Set();
  for (const re of totalPatterns) {
    for (const m of t.matchAll(re)) {
      if (seen.has(m.index)) continue;
      seen.add(m.index);
      // "a total of one high-severity issue" is a severity count, not a total
      const after = t.slice(m.index, m.index + m[0].length);
      if (new RegExp(`${NUMBER}\\s+${SEV_WORD}`, 'i').test(after)) continue;
      add(totals, { n: toNumber(m[1]), quote: m[0] });
    }
  }

  // Not part of a decimal or reference: "6.2 Low" in an issue matrix is finding 6.2.
  const NOT_DECIMAL = '(?<![\\d.])';
  const sevPatterns = [
    // "9 Low", "nine Low-risk", "3 Informational findings", "one high-severity issue"
    new RegExp(`${NOT_DECIMAL}\\b${NUMBER}\\s+(?:x\\s+)?${SEV_WORD}\\b(?![-\\s]privilege)`, 'gi'),
    // "nine of Low risk", "two of which were High"
    new RegExp(`${NOT_DECIMAL}\\b${NUMBER}\\s+(?:of\\s+(?:which\\s+(?:were|was|are|is)\\s+(?:rated\\s+)?)?)${SEV_WORD}\\b`, 'gi'),
    // "Low: 9", "Low – 9" - but not tool output such as testssl's "LOW: 64 Bit + DES"
    new RegExp(`\\b${SEV_WORD}\\s*[:\\-–]\\s*(\\d{1,3})\\b(?![.\\d]|\\s*-?\\s*bits?\\b)`, 'gi'),
  ];
  const sevSeen = new Set();
  sevPatterns.forEach((re, idx) => {
    for (const m of t.matchAll(re)) {
      const [n, sev] = idx === 2 ? [m[2], m[1]] : [m[1], m[2]];
      const key = `${m.index}`;
      if (sevSeen.has(key)) continue;
      sevSeen.add(key);
      const num = toNumber(n);
      // "a Low" / "an Informational" read as 1 only when followed by an issue noun,
      // otherwise "a low likelihood" would count.
      if (/^an?$/i.test(n) && !new RegExp(`^${SEV_WORD}[-\\s]*(?:risk|severity|rated)?[-\\s]*${ISSUE_NOUN}`, 'i')
        .test(t.slice(m.index + m[0].length - m[2].length, m.index + m[0].length + 40))) continue;
      add(severities, { severity: severityKey(sev), n: num, quote: m[0] });
    }
  });
  return { totals, severities };
}

/**
 * Compares what text claims with the real counts. Returns a list of disagreements:
 *   [{ kind: 'total'|'severity', severity?, stated, actual, quote }]
 */
function countMismatches(text, counts) {
  const { totals, severities } = statedCounts(text);
  const out = [];
  for (const s of totals) {
    if (s.n !== counts.total) out.push({ kind: 'total', stated: s.n, actual: counts.total, quote: s.quote, strong: s.n >= 2 });
  }
  for (const s of severities) {
    if (!s.severity) continue;
    if (s.n !== counts[s.severity]) {
      // "One low-severity issue relates to ..." names one of several, so a stated 1 is
      // weak evidence; 2+ (or a severity with none at all) is a real claim about the count.
      out.push({
        kind: 'severity', severity: s.severity, stated: s.n, actual: counts[s.severity], quote: s.quote,
        strong: s.n >= 2 || counts[s.severity] === 0,
      });
    }
  }
  return out;
}

/**
 * Severity cells in an Issue Matrix table (HTML): rows whose cells include a bare
 * severity word. Returns counts in findingCounts' shape, or null when the text has no
 * table rows with a severity cell.
 */
function matrixCounts(html) {
  const rows = String(html ?? '').match(/<tr\b[\s\S]*?<\/tr>/gi) || [];
  const out = { total: 0, critical: 0, high: 0, medium: 0, low: 0, informational: 0, unknown: 0 };
  let any = false;
  for (const row of rows) {
    const cells = (row.match(/<t[dh]\b[\s\S]*?<\/t[dh]>/gi) || [])
      .map((c) => htmlToText(c.replace(/<\/?t[dh]\b[^>]*>/gi, '')).replace(/\s+/g, ' ').trim().toLowerCase());
    if (cells.some((c) => /^(risk|severity|id|title)$/.test(c))) continue; // header row
    const sev = cells.map(severityKey).find(Boolean);
    if (!sev) continue;
    any = true;
    out.total += 1;
    out[sev] += 1;
  }
  return any ? out : null;
}

function describeCounts(c) {
  const parts = SEVERITIES.filter((s) => c[s]).map((s) => `${c[s]} ${s === 'informational' ? 'Informational' : s[0].toUpperCase() + s.slice(1)}`);
  return `${c.total} ${c.total === 1 ? 'issue' : 'issues'}${parts.length ? ` (${parts.join(', ')})` : ''}`;
}

module.exports = {
  SEVERITIES, severityKey, findingCounts, statedCounts, countMismatches, matrixCounts, htmlToText,
  describeCounts, toNumber,
};
