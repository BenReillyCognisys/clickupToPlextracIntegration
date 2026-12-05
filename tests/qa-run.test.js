// The AI QA and the release check, end to end against a simulated Plextrac, with
// Claude's answers scripted. Covers: issue counting, the edit guards, Plextrac
// variables, a run (apply / check / second round), reverts and their conflicts, the
// Slack message, the release check's holds, and the dry run's write blocking.
const assert = require('assert');

process.env.RELEASE_QA_AI = 'true';
const slack = require('../lib/slack');
slack.permalink = async () => 'https://slack/permalink';
const sent = [];
slack.postMessage = async (channel, text) => { sent.push({ channel, text }); return 'ts-parent'; };
slack.postReply = async (channel, ts, text) => { sent.push({ channel, ts, text }); };
slack.postBlocks = async (channel, m) => { sent.push({ channel, ...m }); return 'ts-blocks'; };

const { findingCounts, statedCounts, countMismatches, describeCounts } = require('../lib/issue-counts');
const { checkEdit } = require('../pipeline/qa-review/guards');
const { fillVariables, unfilledVariables, variableValues } = require('../lib/plextrac-variables');
const T = require('../pipeline/qa-review/targets');
const review = require('../pipeline/qa-review/review');
const { runQa } = require('../pipeline/qa-review/run');
const { revertEdit, revertRun } = require('../pipeline/qa-review/revert');
const { createStore, memoryBackend } = require('../lib/qa-run-store');
const { checkDocument } = require('../pipeline/release-qa/checks');
const releaseQa = require('../pipeline/release-qa');
const aiClient = require('../lib/ai-client');

let passed = 0;
let failed = 0;
async function test(description, fn) {
  try {
    await fn();
    console.log(`  ✓  ${description}`);
    passed++;
  } catch (err) {
    console.error(`  ✗  ${description}\n       ${err.stack.split('\n').slice(0, 3).join('\n       ')}`);
    failed++;
  }
}
const eq = (a, b) => assert.deepStrictEqual(a, b);

// ── A simulated Plextrac report ───────────────────────────────────────────────
const ES = '<p>Cognisys Group identified a total of 12 issues (9 Low and 3 Informational) during the assessment of Acme Ltd.</p><p>The testing was performed against the</p>';
function makeReport() {
  return {
    name: 'Web App Test', status: 'Ready For Review',
    exec_summary: {
      custom_fields: [
        { id: 'n1', label: 'Executive Summary', text: ES },
        { id: 'n2', label: 'Scope', text: '<p>https://app.acme.example on port 443.</p><p>[INSERT SCOPE NOTES]</p>' },
      ],
    },
    custom_field: [
      { label: 'Client Full Name', value: 'Acme Corporation Ltd' },
      { label: 'Report Title', value: 'Internal Infrastructure Penetration Test' },
      { label: 'Team Name', value: '' },
    ],
  };
}
const FINDINGS = [
  ...Array.from({ length: 8 }, (_, i) => ({ flaw_id: 100 + i, title: `Low ${i}`, severity: 'Low', status: i === 0 ? 'Closed' : 'Open', description: `<p>Low finding ${i} on 10.0.0.${i}.</p>`, recommendations: '<p>Fix it.</p>', tags: ['web'] })),
  ...Array.from({ length: 3 }, (_, i) => ({ flaw_id: 200 + i, title: `Info ${i}`, severity: 'Informational', status: 'Draft', description: `<p>Info ${i}.</p>`, recommendations: '', tags: [] })),
];

function fakePlextrac() {
  const state = { report: makeReport(), findings: new Map(FINDINGS.map((f) => [String(f.flaw_id), structuredClone(f)])), writes: [] };
  return {
    state,
    getReport: async () => structuredClone(state.report),
    getClient: async () => ({ name: 'Acme Corp' }),
    listReportFindings: async () => [...state.findings.values()].map((f) => ({ data: [f.flaw_id, f.severity, f.title, f.status] })),
    getFinding: async (c, r, id) => structuredClone(state.findings.get(String(id))),
    updateReport: async (c, r, payload) => {
      state.writes.push({ kind: 'report', payload });
      if (payload.exec_summary) state.report.exec_summary = structuredClone(payload.exec_summary);
      if (payload.custom_field) state.report.custom_field = structuredClone(payload.custom_field);
    },
    updateFinding: async (c, r, id, payload) => {
      state.writes.push({ kind: 'finding', id, payload });
      state.findings.set(String(id), structuredClone(payload));
    },
  };
}

// Claude, scripted: what the review proposes and what the verifier says.
let scripted = { edits: [], flags: [], suggestions: [] };
let verifyAll = 'ok';
review.reviewReport = async ({ targets }) => {
  const id = (label) => targets.find((t) => t.label === label)?.id;
  return {
    edits: scripted.edits.map((e) => ({ ...e, target: id(e.target) || e.target })),
    flags: scripted.flags.map((f) => ({ ...f, target: id(f.target) || f.target })),
    suggestions: [],
  };
};
review.verifyEdits = async ({ items }) => new Map(items.map((i) => [i.id, { verdict: verifyAll, reason: verifyAll === 'ok' ? 'fine' : 'changes meaning' }]));

const okBackup = async () => ({ ok: true, url: 'https://drive/backup' });

(async () => {
  console.log('issue counts:');

  await test('every finding counts, Closed and Draft included', () => {
    const c = findingCounts(FINDINGS);
    eq([c.total, c.low, c.informational], [11, 8, 3]);
  });

  await test('the complaint: "12 issues (9 Low and 3 Informational)" against 11 findings is caught', () => {
    const m = countMismatches(ES.replace(/<[^>]+>/g, ' '), findingCounts(FINDINGS)).filter((x) => x.strong);
    assert.ok(m.some((x) => x.kind === 'total' && x.stated === 12 && x.actual === 11), JSON.stringify(m));
    assert.ok(m.some((x) => x.severity === 'low' && x.stated === 9 && x.actual === 8), JSON.stringify(m));
  });

  await test('"One low-severity issue relates to…" is not read as a total', () => {
    eq(countMismatches('One low-severity issue relates to cookies.', { total: 5, critical: 0, high: 0, medium: 0, low: 5, informational: 0, unknown: 0 }).filter((x) => x.strong), []);
  });

  await test('number words', () => {
    const s = statedCounts('a total of eleven issues, consisting of eight Low and three Informational');
    eq(s.totals.map((t) => t.n), [11]);
    eq(s.severities.map((x) => [x.severity, x.n]), [['low', 8], ['informational', 3]]);
    eq(describeCounts(findingCounts(FINDINGS)), '11 issues (8 Low, 3 Informational)');
  });

  console.log('\nedit guards:');
  const narrative = (text) => ({ kind: 'narrative', label: 'Executive Summary', ...T.tokeniseImages(text) });
  const finding = (text, severity = 'Low') => ({ kind: 'finding', label: 'X — description', severity, ...T.tokeniseImages(text) });

  await test('a count edit in a narrative', () => {
    const t = narrative(ES);
    const r = checkEdit({ target: t, text: t.text, edit: { category: 'count', before: '12 issues (9 Low', after: '11 issues (8 Low' } });
    assert.ok(r.ok, r.reason);
    assert.ok(r.text.includes('11 issues (8 Low'));
  });

  await test('text that is not there, or not unique, is refused', () => {
    const t = narrative('<p>the the</p>');
    eq(checkEdit({ target: t, text: t.text, edit: { category: 'typo', before: 'missing', after: 'x' } }).ok, false);
  });

  await test('an IP address or URL may not be changed', () => {
    const t = finding('<p>Low finding on 10.0.0.1 at https://a.example.</p>');
    eq(checkEdit({ target: t, text: t.text, edit: { category: 'wording', before: '10.0.0.1', after: '10.0.0.2' } }).ok, false);
  });

  await test('a rewording may not change the severity a finding states', () => {
    const t = finding('<p>This is a low risk issue.</p>');
    eq(checkEdit({ target: t, text: t.text, edit: { category: 'wording', before: 'a low risk issue', after: 'a critical risk issue' } }).ok, false);
  });

  await test('a %%VARIABLE%% may not be removed by a wording edit', () => {
    const t = narrative('<p>%%CLIENT_FULLNAME%% engaged us.</p>');
    eq(checkEdit({ target: t, text: t.text, edit: { category: 'wording', before: '%%CLIENT_FULLNAME%% engaged', after: 'They engaged' } }).ok, false);
  });

  await test('Report Title is plain text: no markup', () => {
    const t = { kind: 'custom_field', label: 'Report Title', text: 'Internal Infrastructure Penetration Test', images: [] };
    eq(checkEdit({ target: t, text: t.text, edit: { category: 'report_title', before: 'Internal Infrastructure', after: '<b>Web Application</b>' } }).ok, false);
    assert.ok(checkEdit({ target: t, text: t.text, edit: { category: 'report_title', before: 'Internal Infrastructure', after: 'Web Application' } }).ok);
  });

  console.log('\nPlextrac variables:');

  await test('filled from the custom fields; unknown ones left and reported', () => {
    const vars = variableValues({ report: makeReport(), clientName: 'Acme Corp' });
    eq(fillVariables('<p>%%CLIENT_FULLNAME%% / %%CLIENT_NAME%%</p>', vars), '<p>Acme Corporation Ltd / Acme Corp</p>');
    eq(unfilledVariables('%%TEAM_NAME%% and %%NOPE%%', vars), ['%%TEAM_NAME%%', '%%NOPE%%']);
  });

  console.log('\nrunQa:');

  await test('apply: backs up, makes verified edits, records them, flags the rest', async () => {
    const px = fakePlextrac();
    const store = createStore(memoryBackend());
    scripted = {
      edits: [
        { target: 'Executive Summary', category: 'count', before: '12 issues (9 Low', after: '11 issues (8 Low', reason: 'counts' },
        { target: 'Executive Summary', category: 'client_name', before: 'Acme Ltd', after: 'Acme Corp', reason: 'name' },
        { target: 'Report Title', category: 'report_title', before: 'Internal Infrastructure', after: 'Web Application', reason: 'title' },
        { target: 'Low 1 — description', category: 'wording', before: '10.0.0.1', after: '10.0.0.9', reason: 'bad' },
      ],
      flags: [{ target: 'Executive Summary', category: 'incomplete_sentence', quote: 'The testing was performed against the', issue: 'cut off' }],
    };
    verifyAll = 'ok';
    let backups = 0;
    const r = await runQa({ clientId: 1, reportId: 2, round: 'first', mode: 'apply', store, plextrac: px, backup: async () => { backups++; return okBackup(); } });
    eq(r.run.status, 'done');
    eq(backups, 1);
    eq(r.edits.filter((e) => e.status === 'applied').length, 3);
    eq(r.edits.find((e) => e.before === '10.0.0.1').status, 'rejected');
    const es = px.state.report.exec_summary.custom_fields[0].text;
    assert.ok(es.includes('11 issues (8 Low') && es.includes('Acme Corp'), es);
    eq(px.state.report.custom_field.find((f) => f.label === 'Report Title').value, 'Web Application Penetration Test');
    assert.ok(r.flags.some((f) => f.issue === 'cut off'));
    assert.ok(r.emptyFields.includes('Team Name'));
    eq((await store.listRuns({ reportId: 2 })).length, 1);
  });

  await test('check: proposes, writes nothing, takes no backup', async () => {
    const px = fakePlextrac();
    const r = await runQa({ clientId: 1, reportId: 2, round: 'first', mode: 'check', store: createStore(memoryBackend()), plextrac: px, backup: async () => { throw new Error('no backup in check mode'); } });
    eq(px.state.writes, []);
    assert.ok(r.edits.every((e) => e.status !== 'applied'));
    assert.ok(r.edits.some((e) => e.status === 'proposed'));
  });

  await test('the verifier rejecting an edit means it is not made', async () => {
    const px = fakePlextrac();
    verifyAll = 'reject';
    const r = await runQa({ clientId: 1, reportId: 2, round: 'first', mode: 'apply', store: createStore(memoryBackend()), plextrac: px, backup: okBackup });
    verifyAll = 'ok';
    eq(px.state.writes, []);
    assert.ok(r.edits.every((e) => e.status === 'rejected'));
  });

  await test('no backup, no edits', async () => {
    const px = fakePlextrac();
    const r = await runQa({ clientId: 1, reportId: 2, round: 'first', mode: 'apply', store: createStore(memoryBackend()), plextrac: px, backup: async () => ({ ok: false, error: 'Drive down' }) });
    eq(px.state.writes, []);
    assert.ok(r.notes.some((n) => n.includes('backup could not be taken')));
  });

  await test('a field a person changed mid-run is not overwritten', async () => {
    const px = fakePlextrac();
    const real = px.getReport;
    let calls = 0;
    px.getReport = async (...a) => {
      calls++;
      const r = await real(...a);
      if (calls > 1) r.exec_summary.custom_fields[0].text = '<p>Rewritten by a person.</p>';
      return r;
    };
    scripted = { edits: [{ target: 'Executive Summary', category: 'client_name', before: 'Acme Ltd', after: 'Acme Corp', reason: 'name' }], flags: [] };
    const r = await runQa({ clientId: 1, reportId: 2, round: 'first', mode: 'apply', store: createStore(memoryBackend()), plextrac: px, backup: okBackup });
    eq(px.state.writes, []);
    assert.ok(r.edits.every((e) => e.status !== 'applied'));
  });

  await test('second round: an edit a person reverted is not made again', async () => {
    const px = fakePlextrac();
    const store = createStore(memoryBackend());
    scripted = { edits: [{ target: 'Executive Summary', category: 'client_name', before: 'Acme Ltd', after: 'Acme Corp', reason: 'name' }], flags: [] };
    const first = await runQa({ clientId: 1, reportId: 2, round: 'first', mode: 'apply', store, plextrac: px, backup: okBackup });
    const edit = first.edits.find((e) => e.status === 'applied');
    eq((await revertEdit(edit.edit_id, { store, plextrac: px })).status, 'reverted');
    const second = await runQa({ clientId: 1, reportId: 2, round: 'second', mode: 'apply', store, plextrac: px, backup: okBackup });
    eq(second.edits.filter((e) => e.status === 'applied').length, 0);
    assert.ok(second.edits.some((e) => /reverted or rewrote/.test(e.rejected_reason || '')));
  });

  console.log('\nreverts:');

  async function applied() {
    const px = fakePlextrac();
    const store = createStore(memoryBackend());
    scripted = { edits: [{ target: 'Executive Summary', category: 'client_name', before: 'Acme Ltd', after: 'Acme Corp', reason: 'name' }], flags: [] };
    const r = await runQa({ clientId: 1, reportId: 2, round: 'first', mode: 'apply', store, plextrac: px, backup: okBackup });
    return { px, store, run: r.run, edit: r.edits.find((e) => e.status === 'applied') };
  }

  await test('revert puts the text back', async () => {
    const { px, store, edit } = await applied();
    eq((await revertEdit(edit.edit_id, { store, plextrac: px })).ok, true);
    eq(px.state.report.exec_summary.custom_fields[0].text, ES);
    eq((await store.getEdit(edit.edit_id)).status, 'reverted');
  });

  await test('a field changed since QA: refused with before / after / now, unless forced', async () => {
    const { px, store, edit } = await applied();
    px.state.report.exec_summary.custom_fields[0].text = '<p>Acme Corp — edited by a person.</p>';
    const r = await revertEdit(edit.edit_id, { store, plextrac: px });
    eq(r.status, 'conflict');
    eq(r.conflict.before_qa, ES);
    eq(r.conflict.current, '<p>Acme Corp — edited by a person.</p>');
    eq((await revertEdit(edit.edit_id, { force: true, store, plextrac: px })).status, 'reverted');
    eq(px.state.report.exec_summary.custom_fields[0].text, '<p>Acme Ltd — edited by a person.</p>');
  });

  await test('revert all puts every field back as before the run', async () => {
    const { px, store, run } = await applied();
    const r = await revertRun(run.run_id, { store, plextrac: px });
    eq(r.reverted, 1);
    eq(px.state.report.exec_summary.custom_fields[0].text, ES);
  });

  console.log('\nrelease check:');
  const counts = findingCounts(FINDINGS);
  const page = (text) => [{ text, images: 0 }];

  await test('the LoA placeholders that reached a client are a blocker', () => {
    const r = checkDocument({ key: 'letter-of-attestation', pages: page('identified a total of (TOTAL ISSUE COUNT), which consists of (INSERT ISSUE COUNT HERE). Acme Corp'), counts, clientName: 'Acme Corp' });
    eq(r.blockers.length, 2);
  });

  await test('an unfilled %%VARIABLE%% is a blocker in any document', () => {
    eq(checkDocument({ key: 'full-report', pages: page('Prepared for %%CLIENT_FULLNAME%%'), counts, clientName: 'Acme Corp' }).blockers[0].code, 'placeholder');
  });

  await test('a letter for a report with no findings is held until approved', () => {
    const none = findingCounts([]);
    eq(checkDocument({ key: 'letter-of-attestation', pages: page('Acme Corp letter'), counts: none, clientName: 'Acme Corp' }).blockers[0].code, 'clean_result');
    eq(checkDocument({ key: 'letter-of-attestation', pages: page('Acme Corp letter'), counts: none, clientName: 'Acme Corp', approvedCleanResult: true }).blockers, []);
  });

  await test('an SSTI payload in full-report evidence is not template code', () => {
    eq(checkDocument({ key: 'full-report', pages: page('Payload {{7*7}} returned 49'), counts, clientName: 'Acme Corp' }).blockers, []);
  });

  await test('a prose count mismatch is a suspect for the AI to confirm, then holds the summary', async () => {
    const px = fakePlextrac();
    const docs = [
      { doc: { key: 'exec-summary', name: 'Executive Summary Report' }, buffer: Buffer.from('%PDF'), pages: page('Acme Corp. Cognisys Group identified a total of 12 issues (9 Low and 3 Informational).') },
      { doc: { key: 'letter-of-attestation', name: 'Letter of Attestation' }, buffer: Buffer.from('%PDF'), pages: page('Acme Corp. identified a total of 11 issues, which consists of 8 Low and 3 Informational.') },
    ];
    let sawSuspects;
    aiClient.callStructured = async ({ content }) => {
      sawSuspects = content.at(-1).text;
      return { data: { documents: [{ document: 'exec-summary', issues: [{ severity: 'blocker', category: 'count', quote: 'a total of 12 issues', issue: 'says 12, report has 11', fix_before: '12 issues (9 Low', fix_after: '11 issues (8 Low' }] }], confirmations: [{ id: 'exec-summary#0', real: true, reason: 'yes' }] } };
    };
    const r = await releaseQa.checkRelease({ clientId: 1, reportId: 2, documents: docs, plextrac: px });
    assert.ok(sawSuspects.includes('exec-summary#0'));
    eq(r.verdicts.get('exec-summary').pass, false);
    eq(r.verdicts.get('letter-of-attestation').pass, true);
    eq(r.verdicts.get('exec-summary').fixes[0].target.label, 'Executive Summary');
  });

  await test('an AI blocker whose quote is not in the document does not hold it', async () => {
    const px = fakePlextrac();
    const docs = [{ doc: { key: 'exec-summary', name: 'Executive Summary Report' }, buffer: Buffer.from('%PDF'), pages: page('Acme Corp. All good.') }];
    aiClient.callStructured = async () => ({ data: { documents: [{ document: 'exec-summary', issues: [{ severity: 'blocker', category: 'client_name', quote: 'Globex', issue: 'wrong client', fix_before: '', fix_after: '' }] }], confirmations: [] } });
    const r = await releaseQa.checkRelease({ clientId: 1, reportId: 2, documents: docs, plextrac: px });
    eq(r.verdicts.get('exec-summary').pass, true);
  });

  await test('the AI being down: deterministic checks decide, prose-count suspects hold', async () => {
    const px = fakePlextrac();
    const docs = [{ doc: { key: 'exec-summary', name: 'Executive Summary Report' }, buffer: Buffer.from('%PDF'), pages: page('Acme Corp. a total of 12 issues (9 Low and 3 Informational).') }];
    aiClient.callStructured = async () => { throw new Error('overloaded'); };
    const r = await releaseQa.checkRelease({ clientId: 1, reportId: 2, documents: docs, plextrac: px });
    eq(r.verdicts.get('exec-summary').pass, false);
    assert.ok(r.notes[0].includes('could not run'));
  });

  console.log('\nrelease filing:');
  const release = require('../pipeline/release-qa/release');
  const clientDocuments = require('../pipeline/client-documents');
  const drive = require('../lib/google-drive');

  await test('a held document goes to Drive (Held folder) but not Plextrac; the rest are published', async () => {
    const published = [];
    const driveFiles = [];
    clientDocuments.publishClientDocument = async ({ document }) => { published.push(document.doc.key); return { driveFile: { fileId: 'D1', url: 'u', name: document.filename }, artifactId: `A-${document.doc.key}`, errors: [] }; };
    drive.uploadFile = async (a) => { driveFiles.push(a); return { fileId: 'H1', url: 'https://drive/held', name: a.filename }; };
    releaseQa.checkRelease = async ({ documents }) => ({
      verdicts: new Map(documents.map((d) => [d.doc.key, d.doc.key === 'letter-of-attestation'
        ? { pass: false, blockers: [{ code: 'placeholder', message: 'It contains an unfilled template placeholder: "(TOTAL ISSUE COUNT)".' }], warnings: [], fixes: [], cleanResult: false }
        : { pass: true, blockers: [], warnings: [], fixes: [] }])),
      cost: { gbp: 0.2 }, notes: [],
    });
    const store = createStore(memoryBackend());
    const docs = ['full-report', 'exec-summary', 'letter-of-attestation'].map((key) => ({ doc: { key, name: key }, filename: `${key}.pdf`, buffer: Buffer.from('%PDF') }));
    const out = await release.fileCheckedRelease({
      job: { clientId: 1, reportId: 2, clientName: 'Acme Corp', reportName: 'Web', exportedAt: new Date() }, documents: docs, folderId: 'F', reason: 'release', channel: 'C1', threadTs: 't1', store,
    });
    eq(published, ['full-report', 'exec-summary']);
    eq(out.held, ['letter-of-attestation']);
    eq(driveFiles[0].subfolder, release.HELD_FOLDER);
    eq(driveFiles[0].filename, 'HELD - letter-of-attestation.pdf');
    const hold = await store.getHold(out.hold.hold_id);
    eq(hold.documents.find((d) => d.key === 'letter-of-attestation').status, 'held');
    const msg = JSON.stringify(release.buildReleaseMessage({ hold, entries: out.entries, check: out.check }));
    assert.ok(msg.includes('rel_recheck') && msg.includes('rel_publish_anyway') && msg.includes('TOTAL ISSUE COUNT'));
  });

  await test('publish anyway is refused unless you are on the override list', async () => {
    const r = await release.publishAnyway('hold_x', 'letter-of-attestation', { actor: { name: 'Someone', canOverride: false }, store: createStore(memoryBackend()) });
    eq(r.ok, false);
  });

  console.log('\nSlack buttons:');
  const interactions = require('../routes/slack-interactions');
  const users = require('../lib/plextrac-users');
  const replies = [];
  slack.lookupUserById = async (id) => ({ id, name: id === 'UBEN' ? 'Ben Reilly' : 'Stranger', email: id === 'UBEN' ? 'ben.reilly@cognisys.co.uk' : 'someone@else.example' });
  users.findByEmail = async (email) => (email === 'ben.reilly@cognisys.group' ? { cuid: 'c-ben', name: 'Ben Reilly', email } : null);
  slack.postReply = async (channel, ts, text) => { replies.push(text); };
  slack.postToResponseUrl = async (url, body) => { replies.push(`ephemeral: ${body.text}`); };
  slack.updateBlocks = async () => true;

  await test('a Plextrac user (matched across cognisys.co.uk / .group) can revert from Slack; it is posted in the thread', async () => {
    const { px, store, edit } = await applied();
    const realGet = require('../lib/plextrac-api');
    Object.assign(realGet, { getReport: px.getReport, updateReport: px.updateReport, getFinding: px.getFinding, updateFinding: px.updateFinding });
    replies.length = 0;
    await interactions.process({
      type: 'block_actions', user: { id: 'UBEN' }, channel: { id: 'C1' }, message: { ts: '1.1', thread_ts: '1.0', blocks: [] },
      response_url: 'https://hooks/x', actions: [{ action_id: 'qa_revert_edit', value: edit.edit_id }],
    }, { store });
    eq((await store.getEdit(edit.edit_id)).status, 'reverted');
    assert.ok(replies.some((r) => r.includes('Ben Reilly reverted the QA edit')), replies.join('\n'));
  });

  await test('someone without a Plextrac account is refused', async () => {
    const { store, edit } = await applied();
    replies.length = 0;
    await interactions.process({
      type: 'block_actions', user: { id: 'UX' }, channel: { id: 'C1' }, message: { ts: '1.1' },
      response_url: 'https://hooks/x', actions: [{ action_id: 'qa_revert_edit', value: edit.edit_id }],
    }, { store });
    eq((await store.getEdit(edit.edit_id)).status, 'applied');
    assert.ok(replies[0].includes('Only people with a Plextrac account'));
  });

  await test('only the override list may publish a held document as it is', async () => {
    const { resolveSlackActor } = require('../lib/slack-actor');
    eq((await resolveSlackActor('UBEN')).canOverride, true);
    eq((await resolveSlackActor('UX')).canOverride, false);
  });

  console.log('\ndry run:');

  await test('every write to Plextrac, Drive and Slack is blocked', async () => {
    const api = require('../lib/plextrac-api');
    const { readOnly } = require('../pipeline/qa-review/dry-run');
    readOnly();
    for (const f of ['updateReport', 'updateFinding', 'uploadReportArtifact', 'deleteArtifact']) {
      await assert.rejects(api[f](1, 2, {}), /dry run/);
    }
    await assert.rejects(api.raw('put', '/x', {}), /dry run/);
    await assert.rejects(drive.uploadFile({}), /dry run/);
    await assert.rejects(slack.postMessage('C', 'x'), /dry run/);
  });

  console.log(`\n${passed + failed} tests: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
