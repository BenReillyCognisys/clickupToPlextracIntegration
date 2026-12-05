// Deterministic checks on a rendered client document, from the text of its pages as
// WeasyPrint laid them out (renderer/render.py extract_text). Nothing here needs AI.
//
//   blocker  the document must not reach the client: an unfilled placeholder or
//            variable, template text, Lorem Ipsum, Jinja left in, no pages, a letter
//            for a report with no findings (held for a person to approve), or a
//            letter whose generated counts disagree with the findings
//   suspect  needs the AI reviewer to confirm before it holds anything: issue counts
//            written in prose (the Executive Summary narrative) that disagree with the
//            findings - prose parsing is best effort
//   warning  worth a look, never holds: a blank page, the client's name nowhere in a
//            summary document

const { countMismatches, describeCounts } = require('../../lib/issue-counts');

const PLACEHOLDERS = [
  { re: /\((?:TOTAL ISSUE COUNT|INSERT ISSUE COUNT HERE|CLIENT NAME|MONTH YEAR|LINKS and APP NAMES|INITIAL ASSESSMENT DATES|RETEST DATE)\)/g, what: 'an unfilled template placeholder' },
  { re: /%%[A-Za-z0-9_ ]+%%/g, what: 'a Plextrac variable with no value' },
  // Evidence in the full report can legitimately hold these (an SSTI payload, a masked
  // card number), so they are only checked in the summary documents.
  { re: /\{\{|\}\}|\{%|%\}/g, what: 'template code', summaryOnly: true },
  { re: /\blorem ipsum\b/gi, what: 'Lorem Ipsum filler text' },
  { re: /\bAPPLICATION NAME\b|\bMONTH YEAR\b|\bCLIENT NAME\b/g, what: 'unfilled template text' },
  { re: /\[(?:INSERT|CONFIRM|TODO|TBC|TBD|ADD|UPDATE)\b[^\]]{0,80}\]/gi, what: 'an author\'s note left in' },
  { re: /\bX{3,}\b/g, what: 'XXX filler', summaryOnly: true },
];

const SUMMARY_DOCS = ['exec-summary', 'letter-of-attestation'];

const textOf = (pages) => (pages || []).map((p) => p.text).join('\n');

function around(text, index, len, width = 60) {
  return text.slice(Math.max(0, index - width), index + len + width).replace(/\s+/g, ' ').trim();
}

/**
 * @param {object} args
 * @param {string} args.key          document key (config/client-documents.js)
 * @param {Array|null} args.pages    [{text, images}] per page, or null if not extracted
 * @param {object} args.counts       lib/issue-counts findingCounts of the report
 * @param {string} args.clientName
 * @param {boolean} [args.retest]    the letter was made as the retest version
 * @param {boolean} [args.approvedCleanResult]  a person approved the clean-result letter
 * @returns {{blockers: Array, suspects: Array, warnings: Array}}  each {code, message, quote}
 */
function checkDocument({ key, pages, counts, clientName, retest = false, approvedCleanResult = false }) {
  const blockers = [];
  const suspects = [];
  const warnings = [];
  if (!pages) {
    warnings.push({ code: 'no_text', message: 'The document\'s text could not be read, so only the AI review checked it.' });
    return { blockers, suspects, warnings };
  }
  if (!pages.length) blockers.push({ code: 'no_pages', message: 'The PDF has no pages.' });
  const text = textOf(pages);

  for (const { re, what, summaryOnly } of PLACEHOLDERS) {
    if (summaryOnly && !SUMMARY_DOCS.includes(key)) continue;
    const seen = new Set();
    for (const m of text.matchAll(re)) {
      if (seen.has(m[0])) continue;
      seen.add(m[0]);
      blockers.push({ code: 'placeholder', message: `It contains ${what}: "${m[0]}".`, quote: around(text, m.index, m[0].length) });
    }
  }

  if (key === 'letter-of-attestation' && counts.total === 0 && !retest && !approvedCleanResult) {
    blockers.push({
      code: 'clean_result',
      message: 'The report has no findings, so the letter would attest to a clean result. A person must approve that wording.',
    });
  }

  const mismatches = countMismatches(text, counts).filter((m) => m.strong);
  for (const m of mismatches) {
    const item = {
      code: 'count_mismatch',
      message: `It says ${m.stated}${m.severity ? ` ${m.severity}` : ''}${m.kind === 'total' ? ' issues in total' : ''}, but the report has ${m.actual} (${describeCounts(counts)}).`,
      quote: m.quote,
    };
    // The letter's counts are generated, so a disagreement there is a real fault.
    if (key === 'letter-of-attestation') blockers.push(item); else suspects.push(item);
  }

  pages.forEach((p, i) => {
    if ((p.text || '').replace(/\s+/g, '').length < 15 && !p.images) {
      warnings.push({ code: 'blank_page', message: `Page ${i + 1} of ${pages.length} looks blank.` });
    }
  });

  if (SUMMARY_DOCS.includes(key) && clientName && !text.toLowerCase().includes(String(clientName).toLowerCase())) {
    warnings.push({ code: 'client_name_missing', message: `"${clientName}" doesn't appear anywhere in it.` });
  }
  return { blockers, suspects, warnings };
}

module.exports = { checkDocument, textOf, PLACEHOLDERS };
