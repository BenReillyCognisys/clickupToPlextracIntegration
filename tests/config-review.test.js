const assert = require('assert');
const { spawnSync } = require('child_process');

// The Configuration Review Report (pipeline/client-documents/config-review.js,
// jinja2-export-templates/cognisys-config-review.j2): the posture rule, the data the
// template is given, and the real template rendered to HTML by the real renderer.
// Plextrac is stubbed; the renderer tests are SKIPPED where Jinja2 isn't installed.

const api = require('../lib/plextrac-api');
const renderer = require('../lib/pdf-renderer');
const data = require('../pipeline/client-documents/data');
const {
  generateConfigReview, configReviewFilename, isGoodPracticeFinding, exportClientConfigReviews,
} = require('../pipeline/client-documents/config-review');
const fx = require('./fixtures/client-report');

const eq = (a, b) => assert.deepStrictEqual(a, b);
const noJinja = spawnSync(renderer.pythonPath(), ['-c', 'import jinja2'], { stdio: 'ignore' }).status === 0
  ? undefined : 'Jinja2 not installed for the renderer';

let passed = 0, failed = 0, skipped = 0;
function test(description, fn, { skip } = {}) {
  if (skip) {
    console.log(`  -  SKIPPED ${description} (${skip})`);
    skipped++;
    return Promise.resolve();
  }
  return Promise.resolve()
    .then(fn)
    .then(() => { console.log(`  ✓  ${description}`); passed++; })
    .catch((err) => { console.error(`  ✗  ${description}\n       ${err.message}`); failed++; });
}

const summary = (critical, high, medium, low, informational = 0) => ({
  critical: { total: critical }, high: { total: high }, medium: { total: medium },
  low: { total: low }, informational: { total: informational },
});

const EXPORTED_AT = new Date('2026-10-16T11:00:00Z');

// Plextrac, as the single-finding endpoint returns the fixture findings.
function stubPlextrac({ findings = Object.values(fx.fullFindings) } = {}) {
  const calls = { getFinding: [] };
  api.getReport = async () => structuredClone(fx.report);
  api.getClient = async () => structuredClone(fx.clientRecord);
  api.listReportFindings = async () => findings.map((f) => ({ flaw_id: f.flaw_id, title: f.title, severity: f.severity, status: f.status }));
  // Each finding belongs to whichever report it is fetched for (the batch export asks for several).
  api.getFinding = async (c, r, id) => { calls.getFinding.push([c, r, id]); return { ...structuredClone(findings.find((f) => f.flaw_id === id)), report_id: r }; };
  return calls;
}

async function html(opts = {}) {
  stubPlextrac(opts);
  const r = await generateConfigReview({ clientId: 12, reportId: 34, exportedAt: EXPORTED_AT, posture: opts.posture, output: 'html' });
  assert.strictEqual(r.ok, true, r.error);
  return r.buffer.toString('utf8');
}

const section = (page, id) => {
  const m = new RegExp(`<h1 id="${id}">([\\s\\S]*?)(?=<h1 id=|</body>)`).exec(page);
  assert.ok(m, `section ${id} not found`);
  return m[1];
};

(async () => {
  console.log('Overall Security Posture:');

  await test('from the counts: any Critical is Weak, then High, then Medium, else Strong', () => {
    eq(data.postureFromSummary(summary(1, 5, 5, 5)).key, 'weak');
    eq(data.postureFromSummary(summary(0, 1, 5, 5)).key, 'requires-attention');
    eq(data.postureFromSummary(summary(0, 0, 6, 1)).key, 'moderate'); // the HL AWS report
    eq(data.postureFromSummary(summary(0, 0, 0, 3, 2)).key, 'strong');
    eq(data.postureFromSummary(summary(0, 0, 0, 0, 0)).key, 'strong');
    eq(data.postureFromSummary({}).key, 'strong');
  });

  await test('--posture takes the key, the label, any case, spaces or underscores', () => {
    for (const v of ['requires-attention', 'Requires Attention', 'REQUIRES_ATTENTION', '  requires  attention ']) {
      eq(data.parsePosture(v)?.label, 'Requires Attention');
    }
    eq(data.parsePosture('Weak').key, 'weak');
    eq(data.parsePosture('poor'), null);
    eq(data.parsePosture(''), null);
  });

  console.log('\nTemplate data:');

  await test('each finding carries its title, severity, status and description - nothing else', () => {
    const ctx = data.templateContext({
      report: fx.report, clientRecord: fx.clientRecord, findings: Object.values(fx.fullFindings),
      exportedAt: EXPORTED_AT, detail: 'key-points', posture: true,
    });
    for (const f of ctx.FINDINGS) eq(Object.keys(f).sort(), ['description', 'severity', 'status', 'title']);
    const text = JSON.stringify(ctx.FINDINGS);
    for (const leak of ['Steps for', 'Fix ', 'INTERNAL-ASSIGNEE', 'INTERNAL-TICKET', 'INTERNAL-EXHIBIT', 'INTERNAL-OTHER-FINDING', 'host-1.acme.example']) {
      assert.ok(!text.includes(leak), leak);
    }
  });

  await test('the posture is worked out from the counts, or the one set by hand', () => {
    const base = { report: fx.report, clientRecord: fx.clientRecord, findings: fx.findings, exportedAt: EXPORTED_AT, posture: true };
    eq(data.templateContext(base).REPORT_INFO.security_posture, { key: 'requires-attention', label: 'Requires Attention', source: 'counts' });
    eq(data.templateContext({ ...base, postureOverride: 'strong' }).REPORT_INFO.security_posture, { key: 'strong', label: 'Strong', source: 'set' });
    assert.throws(() => data.templateContext({ ...base, postureOverride: 'poor' }), /unknown security posture "poor"/);
  });

  await test('the other documents are not given a posture', () => {
    const ctx = data.templateContext({ report: fx.report, clientRecord: fx.clientRecord, findings: fx.findings, exportedAt: EXPORTED_AT });
    eq(ctx.REPORT_INFO.security_posture, undefined);
  });

  console.log('\nThe report (real template, HTML):');

  await test('every finding is fetched in full, by this client and report', async () => {
    const calls = stubPlextrac();
    await generateConfigReview({ clientId: 12, reportId: 34, exportedAt: EXPORTED_AT, output: 'html' });
    eq(calls.getFinding.map(([c, r]) => [c, r]), [[12, 34], [12, 34], [12, 34], [12, 34]]);
  }, { skip: noJinja });

  await test('an unknown --posture is refused before Plextrac is contacted', async () => {
    let contacted = false;
    api.getReport = async () => { contacted = true; return fx.report; };
    await assert.rejects(generateConfigReview({ clientId: 12, reportId: 34, posture: 'poor', output: 'html' }), /unknown posture "poor"/);
    assert.ok(!contacted);
  });

  await test('cover: report title, version, ordinal issue date and Author 1', async () => {
    const page = await html();
    assert.ok(page.includes('<p class="cv-title">Web Application Penetration Test Report</p>'));
    assert.ok(page.includes('Version 1.2'));
    assert.ok(page.includes('<p class="cv-date">16th October 2026</p>'));
    assert.ok(page.includes('<p class="cv-author">Jane Tester</p>'));
  }, { skip: noJinja });

  await test('1.1 Introduction: the client, the delivery date, the author', async () => {
    const s1 = section(await html(), 's1');
    assert.ok(s1.includes('This has been prepared for Acme Corp, with the report being delivered on the 16th of October 2026.'));
    assert.ok(s1.includes('Author: Jane Tester'));
    assert.ok(s1.includes('Author Email: jane@cognisys.example'));
  }, { skip: noJinja });

  await test('1.2 Vulnerability Overview: the live counts, and the posture from them', async () => {
    const s1 = section(await html(), 's1');
    const cells = [...s1.matchAll(/<td class="n ([^"]*)">(\d+)<\/td>/g)].map((m) => [m[1], Number(m[2])]);
    eq(cells, [['zero', 0], ['sev-high', 2], ['zero', 0], ['sev-low', 1], ['sev-informational', 1]]);
    assert.ok(s1.includes('<td class="requires-attention on">Requires Attention</td>'));
    eq((s1.match(/ on">/g) || []).length, 1);
  }, { skip: noJinja });

  await test('1.2 Vulnerability Overview: --posture overrides the counts', async () => {
    const s1 = section(await html({ posture: 'weak' }), 's1');
    assert.ok(s1.includes('<td class="weak on">Weak</td>'));
    assert.ok(s1.includes('<td class="requires-attention">Requires Attention</td>'));
  }, { skip: noJinja });

  await test('3. Key Points: one row per finding, most severe first, with its Plextrac description', async () => {
    const s3 = section(await html(), 's3');
    const rows = [...s3.matchAll(/<td class="sev [^"]*">([^<]*)<\/td>\s*<td class="title">([^<]*)<\/td>/g)].map((m) => [m[1], m[2]]);
    eq(rows, [['HIGH', 'SQL Injection in login'], ['HIGH', 'Stored XSS'], ['LOW', 'Missing HSTS'], ['INFO', 'Server banner']]);
    eq((s3.match(new RegExp(fx.SECRET, 'g')) || []).length, 4);
    for (const leak of ['Steps for', 'Fix SQL', 'host-1.acme.example']) assert.ok(!s3.includes(leak), leak);
  }, { skip: noJinja });

  await test('good-practice notes are recognised; real Informational findings are not', () => {
    const info = (title, severity = 'Informational') => isGoodPracticeFinding({ title, severity });
    for (const t of ['Good Security Best Practices Observed', 'Good Security Practices Observed', 'Security Best Practices Observed',
      'Positive Observations', 'Positive Security Findings', 'Strong Controls In Place', 'good practice - observed', 'Good Practices Identified',
      // Labelled "Good Practice:" (Smart Pensions report 878300006): the label decides, whatever follows.
      'Good Practice: Appdome Application Protections Confirmed Effective',
      'Good Practice: Application Repackaging Defeated by Integrity Checking',
      'Good Practice: No Cleartext Traffic Observed and RASP Not Triggered by Proxy',
      'Positive Observation – TLS 1.3 Only', 'Good Security Practice - MFA Enforced']) {
      assert.ok(info(t), t);
    }
    for (const t of ['Server banner', 'Best Practice Recommendations', 'Good practice not observed', 'Best Practice Deviations Identified',
      'Missing best practices observed', 'Strong password policy', 'Positive Observations with Exceptions', 'Areas for Improvement Identified',
      'Build Signed with the Android Debug Certificate', 'Deep-Link Entry Points and Backend Host Disclosure',
      'Best Practice Not Followed: Debug Logging Enabled']) {
      assert.ok(!info(t), t);
    }
    assert.ok(!info('Good Security Best Practices Observed', 'Low'), 'only Informational is dropped');
    assert.ok(!info('Good Practice: Appdome Application Protections Confirmed Effective', 'Medium'), 'only Informational is dropped');
  });

  await test('3. Key Points: a "Good Security Best Practices Observed" finding is left out of the table, counts and fetches', async () => {
    const good = { ...fx.fullFindings[Object.keys(fx.fullFindings)[0]], flaw_id: 999, title: 'Good Security Best Practices Observed', severity: 'Informational' };
    const findings = [...Object.values(fx.fullFindings), good];
    const calls = stubPlextrac({ findings });
    const r = await generateConfigReview({ clientId: 12, reportId: 34, exportedAt: EXPORTED_AT, output: 'html' });
    assert.strictEqual(r.ok, true, r.error);
    const page = r.buffer.toString('utf8');
    assert.ok(!page.includes('Good Security Best Practices Observed'));
    eq(r.summary.informational.total, 1);
    eq(r.dropped, ['Good Security Best Practices Observed']);
    assert.ok(!calls.getFinding.some(([, , id]) => id === 999), 'not fetched');
  }, { skip: noJinja });

  await test('3. Key Points: a finding with no description says so in red', async () => {
    const findings = Object.values(fx.fullFindings).map((f) => ({ ...f, description: f.flaw_id === 3 ? '<p>&nbsp;</p>' : f.description }));
    const s3 = section(await html({ findings }), 's3');
    eq((s3.match(/NOTE: this finding has no description in Plextrac\./g) || []).length, 1);
  }, { skip: noJinja });

  await test('3. Key Points: no findings prints the red note, never an empty table', async () => {
    const s3 = section(await html({ findings: [] }), 's3');
    assert.ok(s3.includes('NOTE: no findings were found on this report in Plextrac.'));
    assert.ok(!s3.includes('<table'));
  }, { skip: noJinja });

  await test('2. Introduction and 4. Consultant Comments: the narratives, the Executive Summary in full', async () => {
    const page = await html();
    const s2 = section(page, 's2');
    assert.ok(s2.includes('Cognisys was engaged by Acme Corp'));
    assert.ok(s2.includes('https://portal.acme.example'));
    assert.ok(s2.includes('Testing was performed against staging.'));
    assert.ok(section(page, 's4').includes('ORIGINAL EXEC SUMMARY: two high-risk issues were found'));
  }, { skip: noJinja });

  await test('headings inside a narrative are subheadings, outside the section numbering', async () => {
    const report = structuredClone(fx.report);
    report.exec_summary.custom_fields.find((f) => f.label === 'Executive Summary').text = '<h2>Security Posture</h2><p>Body.</p>';
    api.getReport = async () => structuredClone(report);
    const s4 = section(await (async () => {
      const r = await generateConfigReview({ clientId: 12, reportId: 34, exportedAt: EXPORTED_AT, output: 'html' });
      return r.buffer.toString('utf8');
    })(), 's4');
    assert.ok(s4.includes('<div class="narrative"><h2>Security Posture</h2>'));
  }, { skip: noJinja });

  await test('5. Appendix is the static severity table and likelihood / impact', async () => {
    const s5 = section(await html(), 's5');
    for (const sev of ['Critical', 'High', 'Medium', 'Low', 'Informational']) assert.ok(s5.includes(`>${sev}</td>`), sev);
    assert.ok(s5.includes('Likelihood / Ease of exploitation'));
  }, { skip: noJinja });

  await test('a missing narrative or author is printed as a red note', async () => {
    const report = structuredClone(fx.report);
    report.exec_summary.custom_fields = report.exec_summary.custom_fields.filter((f) => f.label !== 'Scope');
    report.custom_field = report.custom_field.filter((f) => f.label !== 'Author 1');
    stubPlextrac();
    api.getReport = async () => structuredClone(report);
    const r = await generateConfigReview({ clientId: 12, reportId: 34, exportedAt: EXPORTED_AT, output: 'html' });
    const page = r.buffer.toString('utf8');
    assert.ok(page.includes('NOTE: Report Narrative Scope is missing from your Plextrac report.'));
    assert.ok(page.includes('(Author 1 is blank in Plextrac)'));
  }, { skip: noJinja });

  await test('the title is the report Name up to the "|", not the Report Title field', async () => {
    const report = structuredClone(fx.report);
    report.name = 'AWS Cloud Benchmark New Ireland | October 2026';
    const field = report.exec_summary.custom_fields.find((f) => f.label === 'Report Title');
    if (field) field.text = 'Something Else';
    stubPlextrac();
    api.getReport = async () => structuredClone(report);
    const r = await generateConfigReview({ clientId: 12, reportId: 34, exportedAt: EXPORTED_AT, output: 'html' });
    const page = r.buffer.toString('utf8');
    assert.ok(page.includes('<p class="cv-title">AWS Cloud Benchmark New Ireland Report</p>'));
    assert.ok(page.includes('<td>AWS Cloud Benchmark New Ireland</td>'));
    assert.ok(!page.includes('Something Else'));
    eq(r.filename, 'AWS Cloud Benchmark New Ireland - October 2026 Executive Summary Report v1.2.html');
  }, { skip: noJinja });

  await test('the filename ends with the version printed on the cover', async () => {
    stubPlextrac();
    const r = await generateConfigReview({ clientId: 12, reportId: 34, exportedAt: EXPORTED_AT, output: 'html' });
    eq(r.version, '1.2');
    eq(r.filename, 'Web Application Penetration Test Executive Summary Report v1.2.html');
    eq(configReviewFilename('A|B', 'pdf', '2.0'), 'A - B Executive Summary Report v2.0.pdf');
    eq(configReviewFilename('', 'pdf'), 'Report Executive Summary Report v1.0.pdf');
  }, { skip: noJinja });

  await test('the filename version: "v1.3" in the field is v1.3; a blank field is v1.0, as the cover prints', async () => {
    for (const [value, expected, cover] of [['v1.3', 'v1.3', 'Version v1.3'], ['', 'v1.0', 'Version 1.0']]) {
      const report = structuredClone(fx.report);
      report.custom_field.find((f) => f.label === 'Version').value = value;
      stubPlextrac();
      api.getReport = async () => structuredClone(report);
      const r = await generateConfigReview({ clientId: 12, reportId: 34, exportedAt: EXPORTED_AT, output: 'html' });
      assert.ok(r.filename.endsWith(` ${expected}.html`), r.filename);
      assert.ok(r.buffer.toString('utf8').includes(cover), cover);
    }
  }, { skip: noJinja });

  console.log('\nEvery Published report on a client:');

  await test('only the Published reports are exported, whatever shape the list rows come in', async () => {
    const calls = stubPlextrac();
    api.listClientReports = async () => [
      { data: [101, 'Q1 Review', null, 'Published'] },
      { data: [102, 'Q2 Review', null, 'Draft'] },
      { id: 103, name: 'Q3 Review', status: ' published ' },
      { id: 104, name: 'Q4 Review', status: 'Approved' },
      { id: 105, name: 'Unlisted status' }, // no status in the list: read from the report
    ];
    const reportStatus = { 105: 'Published' };
    const getReport = api.getReport;
    api.getReport = async (c, r) => ({ ...(await getReport(c, r)), status: reportStatus[r] ?? 'Published' });
    const seen = [];
    const r = await exportClientConfigReviews({ clientId: 12, exportedAt: EXPORTED_AT, output: 'html', onReport: (m) => seen.push(m.reportId) });
    eq(r.client, fx.clientRecord.name);
    eq(r.reports.map((x) => [x.reportId, x.published]), [[101, true], [102, false], [103, true], [104, false], [105, true]]);
    eq(seen, [101, 103, 105]);
    eq(r.made.map((m) => m.ok), [true, true, true]);
    eq([...new Set(calls.getFinding.map(([, reportId]) => reportId))], [101, 103, 105]);
  }, { skip: noJinja });

  await test('one report failing does not stop the rest', async () => {
    stubPlextrac();
    api.listClientReports = async () => [{ data: [201, 'A', null, 'Published'] }, { data: [202, 'B', null, 'Published'] }];
    const getReport = api.getReport;
    api.getReport = async (c, r) => { if (r === 201) throw new Error('HTTP 500'); return getReport(c, r); };
    const r = await exportClientConfigReviews({ clientId: 12, exportedAt: EXPORTED_AT, output: 'html' });
    eq(r.made.map((m) => [m.reportId, m.ok]), [[201, false], [202, true]]);
    assert.match(r.made[0].error, /HTTP 500/);
  }, { skip: noJinja });

  await test('a client with no Published reports exports nothing', async () => {
    const calls = stubPlextrac();
    api.listClientReports = async () => [{ data: [301, 'Draft one', null, 'Draft'] }];
    const r = await exportClientConfigReviews({ clientId: 12, exportedAt: EXPORTED_AT, output: 'html' });
    eq(r.made, []);
    eq(calls.getFinding, []);
  });

  console.log(`\n${passed + failed + skipped} tests: ${passed} passed, ${failed} failed, ${skipped} skipped\n`);
  if (failed > 0) process.exit(1);
})();
