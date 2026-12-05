const assert = require('assert');
const { stripFormatting, hasFormatting, decodeEntities } = require('../lib/html-text');
const {
  getByPath, setByPath, getExecutiveSummarySegments, getFindingSegments, clientNameFromRecord,
  isExcludedSection, getReportCustomFields, findEmptyCustomFields, isOptionalField, isBlankValue,
} = require('../pipeline/qa-review/report-fields');
const { extractPlaceholders, placeholdersPreserved } = require('../lib/placeholders');
const { namesPreserved, countOccurrences } = require('../lib/protected-names');
const { buildFirstRoundMessage } = require('../pipeline/qa-review');
const { buildRunMessages } = require('../pipeline/qa-review/slack-report');
// The second-round tests below cover the announcement and the empty-field notice; the
// AI run in that thread is covered by tests/qa-run.test.js.
process.env.QA_SECOND_ROUND_AI = 'false';
const { postSecondRoundQa, buildSecondRoundMessage } = require('../pipeline/qa-second-round');
const { postReleaseAnnouncement, buildReleaseMessage } = require('../pipeline/qa-released');
const { emptyFieldsLines } = require('../pipeline/qa-review/empty-fields');

// -- Stub the outbound helpers -------------------------------------------------
// The pipelines look these up on the module object at call time, so mutating the
// exports here is enough to keep the announcement tests off Slack and Plextrac.
const slack = require('../lib/slack');
const users = require('../lib/plextrac-users');
const plextrac = require('../lib/plextrac-api');

const posts = [];   // { channel, text } from postMessage
const replies = []; // { channel, threadTs, text } from postReply
slack.postMessage = async (channel, text) => { posts.push({ channel, text }); return 'ts-1'; };
slack.postReply = async (channel, threadTs, text) => { replies.push({ channel, threadTs, text }); };
const updates = [];   // { channel, ts, text } from updateMessage
const reactions = []; // { channel, ts, name } from addReaction
slack.updateMessage = async (channel, ts, text) => { updates.push({ channel, ts, text }); return true; };
let reactionError = null; // set to make reactions.add fail for a name
slack.addReaction = async (channel, ts, name) => {
  if (reactionError && reactionError(name)) throw new Error(`Slack API error: ${reactionError(name)}`);
  reactions.push({ channel, ts, name });
  return true;
};
// The report's approved message, as lib/approved-message-store.js would return it.
const approvedStore = require('../lib/approved-message-store');
let approvedRecord = null;
approvedStore.get = async () => approvedRecord;
approvedStore.set = async () => {};
const SLACK_IDS = { 'ada@example.com': 'U777', 'alice.elvin@cognisys.group': 'UALICE', 'ben.reilly@cognisys.group': 'UBEN' };
slack.lookupUserIdByEmail = async (email) => SLACK_IDS[email] || null;
// The release also files the client documents (tests/client-documents.test.js covers
// that); here only the announcement is under test.
require('../pipeline/client-documents').startClientDocuments = async () => [];
users.cuidMap = async () => new Map([
  ['cuid-ada', { cuid: 'cuid-ada', name: 'Ada Lovelace', email: 'ada@example.com' }],
  ['cuid-alice', { cuid: 'cuid-alice', name: 'Alice Elvin', email: 'alice.elvin@cognisys.group' }],
  ['cuid-ben', { cuid: 'cuid-ben', name: 'Ben Reilly', email: 'ben.reilly@cognisys.group' }],
]);
plextrac.getClient = async () => ({ name: 'Acme Corp' });

let passed = 0;
let failed = 0;

function test(description, fn) {
  try {
    fn();
    console.log(`  ✓  ${description}`);
    passed++;
  } catch (err) {
    console.error(`  ✗  ${description}`);
    console.error(`       ${err.message}`);
    failed++;
  }
}
// Async variant of test(), for the pipeline functions that await Slack.
async function atest(description, fn) {
  try {
    await fn();
    console.log(`  ✓  ${description}`);
    passed++;
  } catch (err) {
    console.error(`  ✗  ${description}`);
    console.error(`       ${err.message}`);
    failed++;
  }
}
const eq = (a, b) => assert.deepStrictEqual(a, b);

// ── html-text ─────────────────────────────────────────────────────────────────
console.log('\nstripFormatting:');

test('strips simple tags', () => {
  eq(stripFormatting('<p>Hello <b>world</b></p>'), 'Hello world');
});

test('converts <br> and </p> to line breaks', () => {
  eq(stripFormatting('<p>Line one</p><p>Line two</p>'), 'Line one\nLine two');
});

test('renders list items as dashes', () => {
  eq(stripFormatting('<ul><li>One</li><li>Two</li></ul>'), '- One\n- Two');
});

test('decodes entities', () => {
  eq(stripFormatting('A &amp; B &lt;tag&gt; &nbsp;end'), 'A & B <tag> end');
});

test('collapses excess blank lines and whitespace', () => {
  eq(stripFormatting('<div>a</div>\n\n\n\n<div>b</div>'), 'a\n\nb');
});

test('returns plain text unchanged', () => {
  eq(stripFormatting('Just plain text.'), 'Just plain text.');
});

console.log('\nhasFormatting:');

test('detects tags', () => eq(hasFormatting('<p>x</p>'), true));
test('detects entities', () => eq(hasFormatting('a &amp; b'), true));
test('plain text has no formatting', () => eq(hasFormatting('plain text'), false));
test('non-string is false', () => eq(hasFormatting(null), false));

test('decodeEntities numeric', () => {
  eq(decodeEntities('&#65;&#x42;'), 'AB');
});

// ── report-fields path helpers ────────────────────────────────────────────────
console.log('\ngetByPath / setByPath:');

test('getByPath nested', () => {
  eq(getByPath({ a: { b: 'x' } }, 'a.b'), 'x');
});

test('getByPath array index', () => {
  eq(getByPath({ a: [{ b: 'y' }] }, 'a[0].b'), 'y');
});

test('setByPath is immutable and updates nested array', () => {
  const orig = { exec_summary: [{ text: 'old' }] };
  const updated = setByPath(orig, 'exec_summary[0].text', 'new');
  eq(updated.exec_summary[0].text, 'new');
  eq(orig.exec_summary[0].text, 'old'); // original untouched
});

// ── exec summary extraction ───────────────────────────────────────────────────
console.log('\ngetExecutiveSummarySegments:');

test('string exec_summary', () => {
  const segs = getExecutiveSummarySegments({ exec_summary: 'Summary text' });
  eq(segs.length, 1);
  eq(segs[0].path, 'exec_summary');
  eq(segs[0].text, 'Summary text');
});

test('array of section objects', () => {
  const segs = getExecutiveSummarySegments({
    exec_summary: [{ title: 'Overview', text: 'A' }, { title: 'Scope', custom_field: 'B' }],
  });
  eq(segs.length, 2);
  eq(segs[0].path, 'exec_summary[0].text');
  eq(segs[1].path, 'exec_summary[1].custom_field');
  eq(segs[1].text, 'B');
});

test('executive_summary fallback field', () => {
  const segs = getExecutiveSummarySegments({ executive_summary: 'Alt' });
  eq(segs[0].text, 'Alt');
});

test('real Plextrac exec_summary.custom_fields shape', () => {
  const segs = getExecutiveSummarySegments({
    exec_summary: {
      custom_fields: [
        { label: 'Overview', text: '<p>One</p>' },
        { label: 'Roadmap', text: '<p>Two</p>' },
      ],
    },
  });
  eq(segs.length, 2);
  eq(segs[0].path, 'exec_summary.custom_fields[0].text');
  eq(segs[0].label, 'exec_summary: Overview');
  eq(segs[1].path, 'exec_summary.custom_fields[1].text');
  eq(segs[1].text, '<p>Two</p>');
});

test('no exec summary → empty', () => {
  eq(getExecutiveSummarySegments({ foo: 'bar' }), []);
});

// ── reduced-review sections (Methodology / Issue Matrix / Limitations) ────────
console.log('\nreduced-review sections:');

test('isExcludedSection matches case-insensitively and as substring', () => {
  eq(isExcludedSection('Methodology'), true);
  eq(isExcludedSection('issue matrix'), true);
  eq(isExcludedSection('Testing Methodology'), true);
  eq(isExcludedSection('Limitations'), true);
  eq(isExcludedSection('Overview'), false);
  eq(isExcludedSection(undefined), false);
});

test('reduced-review sections are kept but tagged clientNameOnly', () => {
  const segs = getExecutiveSummarySegments({
    exec_summary: {
      custom_fields: [
        { label: 'Overview', text: '<p>One</p>' },
        { label: 'Methodology', text: '<p>Method</p>' },
        { label: 'Issue Matrix', text: '<p>Matrix</p>' },
        { label: 'Limitations', text: '<p>Limits</p>' },
        { label: 'Roadmap', text: '<p>Two</p>' },
      ],
    },
  });
  // All sections are retained (none dropped) so client-name still gets checked.
  eq(segs.map(s => s.label), [
    'exec_summary: Overview', 'exec_summary: Methodology', 'exec_summary: Issue Matrix',
    'exec_summary: Limitations', 'exec_summary: Roadmap',
  ]);
  // Narrative sections get the full review; boilerplate ones get client-name only.
  eq(segs.map(s => !!s.clientNameOnly), [false, true, true, true, false]);
});

test('Limitation and Roadmap sections are tagged noDejargon (de-jargon skipped only)', () => {
  const segs = getExecutiveSummarySegments({
    exec_summary: {
      custom_fields: [
        { label: 'Overview', text: '<p>One</p>' },
        { label: 'Methodology', text: '<p>Method</p>' },
        { label: 'Limitation', text: '<p>Limit</p>' },   // singular still matches
        { label: 'Project Roadmap', text: '<p>Plans</p>' },
      ],
    },
  });
  // De-jargon is skipped on Limitation / Roadmap only; the others are unaffected.
  eq(segs.map(s => !!s.noDejargon), [false, false, true, true]);
});

// ── finding extraction ────────────────────────────────────────────────────────
console.log('\ngetFindingSegments:');

test('top-level description + recommendations', () => {
  const segs = getFindingSegments({ description: 'desc', recommendations: 'rec' });
  eq(segs.map(s => s.path).sort(), ['description', 'recommendations']);
});

test('nested under data', () => {
  const segs = getFindingSegments({ data: { description: 'd' } });
  eq(segs[0].path, 'data.description');
});

test('ignores empty fields', () => {
  eq(getFindingSegments({ description: '   ' }), []);
});

// ── report custom fields ──────────────────────────────────────────────────────
console.log('\ncustom fields:');

// The real shape: a flat list of label/value pairs on the report.
const CUSTOM_FIELDS = {
  custom_fields: [
    { label: 'Team Name',        value: 'Red Team' },
    { label: 'Author 1',         value: 'Ada Lovelace' },
    { label: 'Author 1 Title',   value: '' },
    { label: 'Author 1 Email',   value: '<p><br></p>' },
    { label: 'Client Acronym',   value: '' },
    { label: 'Client Full Name', value: '' },
    { label: 'Version',          value: '' },
    { label: 'Report Title',     value: '' },
  ],
};

test('reads label/value pairs off the report', () => {
  const read = getReportCustomFields(CUSTOM_FIELDS);
  eq(read.length, 8);
  eq(read[0], { path: 'custom_fields[0]', label: 'Team Name', value: 'Red Team' });
});

test('flags empty required fields only', () => {
  eq(findEmptyCustomFields(CUSTOM_FIELDS), ['Author 1 Title', 'Author 1 Email']);
});

test('nothing flagged when every required field is filled', () => {
  eq(findEmptyCustomFields({ custom_fields: [{ label: 'Team Name', value: 'Red Team' }] }), []);
});

test('no custom fields on the report → nothing flagged', () => {
  eq(findEmptyCustomFields({}), []);
});

test('optional labels match exactly, case- and whitespace-insensitively', () => {
  eq(isOptionalField('client acronym'), true);
  eq(isOptionalField('  Client   Full Name '), true);
  eq(isOptionalField('Client Contact Name'), false);
  eq(isOptionalField('Author 1'), false);
});

test('blank values: whitespace, empty markup and entities count as empty', () => {
  eq(isBlankValue(''), true);
  eq(isBlankValue('   '), true);
  eq(isBlankValue('<p>&nbsp;</p>'), true);
  eq(isBlankValue(null), true);
  eq(isBlankValue(undefined), true);
  eq(isBlankValue([]), true);
  eq(isBlankValue('<p>Ada</p>'), false);
  eq(isBlankValue(0), false);
});

test('tolerates title/text key names', () => {
  eq(findEmptyCustomFields({ custom_fields: [{ title: 'Team Name', text: '' }] }), ['Team Name']);
});

test('an unlabelled empty field is reported by its path', () => {
  eq(findEmptyCustomFields({ custom_fields: [{ value: '' }] }), ['custom_fields[0]']);
});

// ── client name extraction ────────────────────────────────────────────────────
console.log('\nclientNameFromRecord:');

test('object with name', () => eq(clientNameFromRecord({ name: 'Acme' }, 'fb'), 'Acme'));
test('array data shape', () => eq(clientNameFromRecord({ data: [12, 'Acme Corp'] }, 'fb'), 'Acme Corp'));
test('falls back', () => eq(clientNameFromRecord(null, 'fb'), 'fb'));

// ── placeholder guard ─────────────────────────────────────────────────────────
console.log('\nplaceholders:');

test('extracts and sorts %% placeholders', () => {
  eq(extractPlaceholders('a %%CLIENT_SHORTNAME%% b %%REPORT_START_DATE%%'),
    ['%%CLIENT_SHORTNAME%%', '%%REPORT_START_DATE%%']);
});

test('none found → empty', () => eq(extractPlaceholders('plain text'), []));

test('preserved when unchanged (reorder allowed)', () => {
  eq(placeholdersPreserved('x %%A%% y %%B%%', 'y %%B%% then %%A%% rewritten'), true);
});

test('rejected when a placeholder is removed', () => {
  eq(placeholdersPreserved('Engaged by %%CLIENT_SHORTNAME%%.', 'Engaged by Bank of Days.'), false);
});

test('rejected when a placeholder is altered', () => {
  eq(placeholdersPreserved('%%CLIENT_SHORTNAME%%', '%%CLIENT_NAME%%'), false);
});

test('rejected when a placeholder is added', () => {
  eq(placeholdersPreserved('no tokens', 'now has %%CLIENT_SHORTNAME%%'), false);
});

// ── protected names guard ─────────────────────────────────────────────────────
console.log('\nprotected names:');

const COG = ['Cognisys Group Limited', 'Cognisys Group', 'Cognisys'];

test('counts occurrences case-insensitively', () => {
  eq(countOccurrences('Cognisys and COGNISYS again', 'Cognisys'), 2);
});

test('preserved when Cognisys is left intact', () => {
  eq(namesPreserved('Cognisys were engaged by %%CLIENT_SHORTNAME%%.',
    'Cognisys were engaged by Acme.', COG), true);
});

test('rejected when Cognisys is replaced (the reported bug)', () => {
  eq(namesPreserved('Cognisys were engaged to test.', 'Ben Test were engaged to test.', COG), false);
});

test('preserved when an unrelated client name is corrected', () => {
  eq(namesPreserved('MMA Guru asked Cognisys to test.', 'Mental Outlaw Inc asked Cognisys to test.', COG), true);
});

// ── AI QA thread messages ─────────────────────────────────────────────────────
console.log('\nbuildRunMessages:');

const RUN = { run_id: 'qarun_1', round: 'first', mode: 'apply', status: 'done', report_url: 'https://x/report/1', cost: { gbp: 0.42 }, backup: { url: 'https://drive/backup' } };
const EDIT = { edit_id: 'qaedit_1', status: 'applied', category: 'client_name', target: { kind: 'narrative', label: 'Executive Summary' }, before: 'Acme Ltd', after: 'Acme Corp', reason: 'wrong client name' };

test('summary, a Revert button per edit made, and Revert all', () => {
  const msgs = buildRunMessages({ run: RUN, edits: [EDIT], flags: [], suggestions: [], notes: [], emptyFields: [] });
  const all = JSON.stringify(msgs);
  eq(msgs[0].blocks[0].text.text.includes('1 edit(s) made'), true);
  eq(all.includes('£0.42'), true);
  eq(all.includes('https://drive/backup'), true);
  eq(all.includes('"action_id":"qa_revert_run"'), true);
  eq(msgs[1].blocks.some((b) => b.accessory?.action_id === 'qa_revert_edit' && b.accessory.value === 'qaedit_1'), true);
});

test('check mode: the edits it would make, no Revert buttons', () => {
  const msgs = buildRunMessages({ run: { ...RUN, mode: 'check' }, edits: [{ ...EDIT, status: 'proposed' }], flags: [], suggestions: [], notes: [], emptyFields: [] });
  const all = JSON.stringify(msgs);
  eq(all.includes('check only, nothing changed in Plextrac'), true);
  eq(all.includes('qa_revert'), false);
});

test('flags and empty custom fields, @-ing the submitter', () => {
  const msgs = buildRunMessages({
    run: RUN, edits: [], notes: [], suggestions: [],
    flags: [{ target_label: 'Scope', category: 'incomplete_sentence', issue: 'cut off', quote: 'The test was performed against the' }],
    emptyFields: ['Author 1 Title'],
  }, { submitter: '<@U123>' });
  const all = JSON.stringify(msgs);
  eq(all.includes('<@U123> please fill these in'), true);
  eq(all.includes('Author 1 Title'), true);
  eq(all.includes('cut off'), true);
});

console.log('\nbuildFirstRoundMessage:');

test('hyperlinks the client and report names', () => {
  eq(
    buildFirstRoundMessage({
      clientName: 'Acme Corp',
      clientUrl: 'https://x/client/1',
      reportName: 'Web App Pentest',
      reportUrl: 'https://x/client/1/report/2',
    }),
    'Client: <https://x/client/1|Acme Corp> - <https://x/client/1/report/2|Web App Pentest> ready for first round of QA',
  );
});

test('escapes mrkdwn-special characters in link text', () => {
  const msg = buildFirstRoundMessage({
    clientName: 'A & B <Ltd>',
    clientUrl: 'https://x/client/1',
    reportName: 'Q1 <draft>',
    reportUrl: 'https://x/report/2',
  });
  eq(msg.includes('A &amp; B &lt;Ltd&gt;'), true);
  eq(msg.includes('Q1 &lt;draft&gt;'), true);
});

test('falls back to plain text when a url is missing', () => {
  eq(
    buildFirstRoundMessage({ clientName: 'Acme', reportName: 'Report 5' }),
    'Client: Acme - Report 5 ready for first round of QA',
  );
});

console.log('\nbuildSecondRoundMessage:');

test('hyperlinks names, pings reviewers, and credits the first QA', () => {
  eq(
    buildSecondRoundMessage({
      clientName: 'Acme Corp',
      clientUrl: 'https://x/client/1',
      reportName: 'Web App Pentest',
      reportUrl: 'https://x/client/1/report/2',
      firstQaName: 'Ben Reilly',
      mentions: ['U111', 'U222'],
    }),
    'Client: <https://x/client/1|Acme Corp> - <https://x/client/1/report/2|Web App Pentest> ready for second round of QA <@U111> <@U222>. First QA done by Ben Reilly',
  );
});

test('uses the built-in reviewer list when mentions are omitted', () => {
  const msg = buildSecondRoundMessage({
    clientName: 'Acme', reportName: 'Report 5', firstQaName: 'Ada Lovelace',
  });
  eq(msg.includes('<@U08D2N3RPGV> <@U07R28NJ0KS> <@U07LSK8F8DN> <@U07PYU23RN3>'), true);
  eq(msg.includes('First QA done by Ada Lovelace'), true);
});

test('escapes mrkdwn-special characters in names and the first-QA name', () => {
  const msg = buildSecondRoundMessage({
    clientName: 'A & B <Ltd>',
    reportName: 'Q1 <draft>',
    firstQaName: 'A<b>',
    mentions: [],
  });
  eq(msg.includes('A &amp; B &lt;Ltd&gt;'), true);
  eq(msg.includes('Q1 &lt;draft&gt;'), true);
  eq(msg.includes('First QA done by A&lt;b&gt;'), true);
});

test('omits the mention block when the reviewer list is empty', () => {
  eq(
    buildSecondRoundMessage({ clientName: 'Acme', reportName: 'Report 5', firstQaName: 'Grace', mentions: [] }),
    'Client: Acme - Report 5 ready for second round of QA. First QA done by Grace',
  );
});

console.log('\nbuildReleaseMessage:');

test('hyperlinks names, credits second QA and release, and bookends with a tick', () => {
  eq(
    buildReleaseMessage({
      clientName: 'Acme Corp',
      clientUrl: 'https://x/client/1',
      reportName: 'Web App Pentest',
      reportUrl: 'https://x/client/1/report/2',
      secondQaName: 'Punit Sharma',
      releaseQaName: 'Alice Elvin',
    }),
    ':white_check_mark: Client: <https://x/client/1|Acme Corp> - <https://x/client/1/report/2|Web App Pentest> - Second QA by Punit Sharma - Release by Alice Elvin :white_check_mark:',
  );
});

test('leaves out "Second QA by" when the approver is not known', () => {
  eq(
    buildReleaseMessage({ clientName: 'Acme', reportName: 'Report 5', releaseQaName: 'Grace' }),
    ':white_check_mark: Client: Acme - Report 5 - Release by Grace :white_check_mark:',
  );
});

test('escapes mrkdwn-special characters in names', () => {
  const msg = buildReleaseMessage({
    clientName: 'A & B <Ltd>',
    reportName: 'Q1 <draft>',
    secondQaName: 'C>d',
    releaseQaName: 'A<b>',
  });
  eq(msg.includes('A &amp; B &lt;Ltd&gt;'), true);
  eq(msg.includes('Q1 &lt;draft&gt;'), true);
  eq(msg.includes('Second QA by C&gt;d'), true);
  eq(msg.includes('Release by A&lt;b&gt;'), true);
});

console.log('');
console.log('emptyFieldsLines:');

test('no empty fields → no lines', () => {
  eq(emptyFieldsLines([]), []);
  eq(emptyFieldsLines(undefined), []);
});

test('the release round says the report has already gone out', () => {
  const lines = emptyFieldsLines(['Team Name'], '<@U777>', 'released');
  eq(lines[1].includes('Released with empty custom fields'), true);
  eq(lines[1].includes('ALREADY GONE OUT'), true);
  eq(lines[1].includes('re-issue'), true);
  eq(lines[1].includes('<@U777>'), true);
  // The first two rounds keep the routine wording.
  eq(emptyFieldsLines(['Team Name'], '<@U777>', 'second')[1].includes('please fill these in:'), true);
});

test('lists the fields under a mention-led heading', () => {
  eq(emptyFieldsLines(['Team Name', 'Author 1'], '<@U777>'), [
    '',
    '*Empty custom fields* — <@U777> please fill these in:',
    '• Team Name',
    '• Author 1',
  ]);
});

test('omits the mention when the actor could not be resolved, and escapes labels', () => {
  eq(emptyFieldsLines(['A & B <x>']), [
    '',
    '*Empty custom fields* — please fill these in:',
    '• A &amp; B &lt;x&gt;',
  ]);
});

// ── second-round / release empty-field notices ────────────────────────────────
// Both announcements run the same check as the first round and report it in their
// own message's thread, @-ing the actor who moved the report into that round.
const REPORT_WITH_GAPS = {
  custom_fields: [
    { label: 'Team Name', value: 'Red Team' },
    { label: 'Author 1 Email', value: '' },
    { label: 'Version', value: '' },   // exempt — never reported
  ],
};
const ANNOUNCEMENT = {
  clientId: 1, clientName: 'Acme Corp', clientUrl: 'https://x/client/1',
  reportName: 'Web App Pentest', reportUrl: 'https://x/client/1/report/2',
  actorCuid: 'cuid-ada', reportId: 2,
};

function resetSlack() { posts.length = 0; replies.length = 0; updates.length = 0; reactions.length = 0; approvedRecord = null; reactionError = null; }

(async () => {
  console.log('');
  console.log('second-round / release empty-field notices:');

  await atest('second round replies in its own thread, @-ing whoever sent it on', async () => {
    resetSlack();
    await postSecondRoundQa({ ...ANNOUNCEMENT, report: REPORT_WITH_GAPS });
    eq(posts.length, 1);
    eq(posts[0].text.includes('ready for second round of QA'), true);
    eq(replies.length, 1);
    eq(replies[0].threadTs, 'ts-1');
    eq(replies[0].channel, posts[0].channel);
    eq(replies[0].text.split('\n'), [
      '*Empty custom fields* — <@U777> please fill these in:',
      '• Author 1 Email',
    ]);
  });

  await atest('release replies in its own thread, @-ing whoever released it', async () => {
    resetSlack();
    await postReleaseAnnouncement({ ...ANNOUNCEMENT, report: REPORT_WITH_GAPS });
    eq(posts.length, 1);
    eq(posts[0].text.includes('Release by'), true);
    eq(replies.length, 1);
    eq(replies[0].threadTs, 'ts-1');
    eq(replies[0].text.includes('<@U777>'), true);
    eq(replies[0].text.includes('• Author 1 Email'), true);
    // Release uses its own, louder wording — not the routine "please fill these in".
    eq(replies[0].text.includes('Released with empty custom fields'), true);
  });

  await atest('the release edits the approved message in place, threads under it and ticks it', async () => {
    resetSlack();
    approvedRecord = { channel: 'C-READY', ts: 'ts-approved', approverName: 'Punit Sharma' };
    await postReleaseAnnouncement({ ...ANNOUNCEMENT, actorCuid: 'cuid-alice', report: REPORT_WITH_GAPS });
    eq(posts.length, 0);
    eq(updates, [{
      channel: 'C-READY', ts: 'ts-approved',
      text: ':white_check_mark: Client: <https://x/client/1|Acme Corp> - <https://x/client/1/report/2|Web App Pentest> - Second QA by Punit Sharma - Release by Alice Elvin :white_check_mark:',
    }]);
    eq(reactions, [{ channel: 'C-READY', ts: 'ts-approved', name: 'white_check_mark' }]);
    eq(replies.length, 1);
    eq(replies[0].channel, 'C-READY');
    eq(replies[0].threadTs, 'ts-approved');
  });

  await atest('with no approved message on record, the release line is posted and ticked', async () => {
    resetSlack();
    await postReleaseAnnouncement({ ...ANNOUNCEMENT, actorCuid: 'cuid-ben', report: { custom_fields: [] } });
    eq(updates.length, 0);
    eq(posts[0].text, ':white_check_mark: Client: <https://x/client/1|Acme Corp> - <https://x/client/1/report/2|Web App Pentest> - Release by Ben Reilly :white_check_mark:');
    eq(reactions, [{ channel: posts[0].channel, ts: 'ts-1', name: 'white_check_mark' }]);
  });

  await atest('an approved message since deleted falls back to a new message', async () => {
    resetSlack();
    approvedRecord = { channel: 'C-READY', ts: 'ts-gone', approverName: 'Punit Sharma' };
    const realUpdate = slack.updateMessage;
    slack.updateMessage = async () => false; // message_not_found
    try {
      await postReleaseAnnouncement({ ...ANNOUNCEMENT, actorCuid: 'cuid-ben', report: { custom_fields: [] } });
    } finally {
      slack.updateMessage = realUpdate;
    }
    eq(posts.length, 1);
    eq(posts[0].text.includes('Second QA by Punit Sharma - Release by Ben Reilly'), true);
  });

  await atest('a tick reaction Slack refuses never blocks the release', async () => {
    resetSlack();
    reactionError = () => 'missing_scope';
    await postReleaseAnnouncement({ ...ANNOUNCEMENT, report: REPORT_WITH_GAPS });
    eq(posts.length, 1);
    eq(replies.length, 1); // the empty-fields notice still went out
  });

  await atest('nothing extra is posted when every required field is filled', async () => {
    resetSlack();
    const report = {
      custom_fields: [{ label: 'Team Name', value: 'Red Team' }, { label: 'Version', value: '' }],
    };
    await postSecondRoundQa({ ...ANNOUNCEMENT, report });
    await postReleaseAnnouncement({ ...ANNOUNCEMENT, report });
    eq(posts.length, 2);
    eq(replies.length, 0);
  });

  await atest('a missing report object is skipped, not crashed on', async () => {
    resetSlack();
    await postSecondRoundQa({ ...ANNOUNCEMENT });
    eq(posts.length, 1);
    eq(replies.length, 0);
  });

  // ── Summary ───────────────────────────────────────────────────────────────────
  console.log(`\n${passed + failed} tests: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
})();
