# Client documents (Executive Summary, Letter of Attestation)

When a Plextrac report is **released**, the service files everything that goes with it
(`pipeline/release-exports.js`):

```
Drive:  <reports folder>/<NNN. Month YYYY>/<Client>/
          Plextrac Full Report 2026-09-26 14-30-05.pdf      ← Plextrac's own export
          Executive Summary Report 2026-09-26 14-30-05.pdf  ← made here
          Letter of Attestation 2026-09-26 14-30-05.pdf     ← made here
Plextrac: the two made-here documents on the report's Artifacts tab
```

The full report is exported by Plextrac. The two **client documents** are made by
this service, entirely from Plextrac data, with no AI involved. Each one goes through
these steps:

1. **Plextrac data.** The report, the client and the findings are fetched fresh for this release.
2. **Template.** A reduced copy of that data goes into the document's Jinja2 template (`jinja2-export-templates/*.j2`), which fills itself from it. Real Jinja2 and WeasyPrint render it to PDF, in Python (`renderer/render.py`).
3. **Publish.** The PDF goes into the release's Drive folder and onto the report's Artifacts tab. The Artifacts tab is read back afterwards to confirm the file is attached to this report.

Success is silent in Slack. Anything that fails is listed in the release
announcement's thread, saying what needs doing by hand.

The **Configuration Review Report** (CIS benchmark reviews) uses the same data and
renderer but isn't made on release. It is run from the CLI: see
[config-review-report.md](config-review-report.md).

## Switching a document on or off

Each document has its own switch in `.env`:

```
CLIENT_DOCS_EXEC_SUMMARY_ENABLED=true
CLIENT_DOCS_LETTER_OF_ATTESTATION_ENABLED=true
```

- **Default:** both are on when unset.
- **Turning one off:** `false`, `0`, `off` or `no` (any case) turns a document off. It isn't made at all on release: not rendered, not uploaded to Drive, not uploaded to Plextrac. The full report is still filed as normal. With both off, the release doesn't even fetch the extra Plextrac data.
- **Applying a change:** restart the app (`pm2 restart <app>`) after changing a switch.
- **What the log shows:** the startup log states which documents are on:
  ```
  [INFO] Client documents on release | exec-summary="on (CLIENT_DOCS_EXEC_SUMMARY_ENABLED)" | letter-of-attestation="OFF (CLIENT_DOCS_LETTER_OF_ATTESTATION_ENABLED)"
  ```
  Each release that skips a document says so in its trail:
  ```
  [INFO] Release export: Letter of Attestation skipped — switched off | report_id=277397777 | switch="CLIENT_DOCS_LETTER_OF_ATTESTATION_ENABLED=false"
  ```
- **Previews:** `scripts/preview-client-documents.js` ignores the switches, so a document can be checked before it's switched on.

## What each document contains

**Executive Summary Report** (`cognisys-exec-summary.j2`) contains:

- a cover page
- the Introduction narratives: Overview, Scope, Caveats, Disclaimer and Confidentiality Notice
- the report's own **Executive Summary** narrative, printed in full as written in Plextrac

**Letter of Attestation** (`cognisys-letter-of-attestation.j2`) fills five placeholders:

| Placeholder | Filled from |
|---|---|
| (CLIENT NAME) | the Plextrac client's name, in all four places |
| (MONTH YEAR) | when the testing took place, by month, from the report's start and end dates (UK time): `during November 2026`, `between November and December 2026`, `between December 2025 and January 2026`. Without a readable start date, the month the letter is issued (the release date) |
| (LINKS and APP NAMES) | the **Scope** narrative's hosts, printed as Plextrac shows them: its own table (column widths, header fill, colours) or its own bullet list |
| (TOTAL ISSUE COUNT) | the number of findings, e.g. `4 issues`: **every** finding, whatever its status (Draft and Closed included), so the letter states the same numbers as the full report and the Executive Summary |
| (INSERT ISSUE COUNT HERE) | per severity, e.g. `1 Critical, 1 High, 1 Medium and 1 Informational`; a severity with no findings is left out |

How the Scope narrative is read is set at the top of the template:

- **`SCOPE_END`:** everything from "The following activities were out of scope for this engagement" onwards is dropped.
- **`SCOPE_DROP_LINES`:** headings starting "In-Scope" ("In-Scope URLs", "In-Scope Subnets") are removed; the letter labels the section "Host(s)" itself.
- **`SCOPE_SKIP_WORDS`:** the test accounts never reach a letter sent to third parties. A heading containing one of these words ("User Authentication", "User Accounts:") starts a section that is left out, up to the next heading. An "In-Scope" heading never does, so "In-Scope AWS Accounts" is kept.
- **`SCOPE_SKIP_TABLES`:** a table whose first cell names credentials ("Credentials | Role") is left out even without a heading above it.
- **`SCOPE_TABLE_HEADERS`:** each table's first row is its header (URL | Notes): always printed, and a table with nothing under it is left out.
- **Blank rows:** rows left blank in Plextrac's scope template are skipped.
- **Layout:** Plextrac's HTML is printed as-is, inline styles included, so the table keeps Plextrac's column widths, row heights, padding and colours. The stylesheet only supplies the defaults Plextrac's editor (CKEditor 5) draws with. Tables are left-aligned under "Host(s)"; the CSS comment says how to centre them.
- **Scopes without a table:** a scope written as paragraphs or bullets is printed as written.

Anything the template can't fill prints its original placeholder **in red**, so a
letter never goes out with a silent gap. This includes a report whose scope table was
left blank, and a report with no findings. The template deliberately doesn't claim
"no issues" for an empty list.

None of that red reaches a client: the **release check** (see [qa-review.md](qa-review.md#the-release-check-pipelinerelease-qa))
reads every document before it is uploaded and holds any with a placeholder, an
unfilled `%%VARIABLE%%`, or counts that disagree with the findings. A standard letter
for a report with no findings is always held, with an **Approve clean-result letter**
button (Ben, Punit, Alice) that prints "During the assessment, Cognisys Group did not
identify any security issues." (`CLEAN_RESULT_SENTENCE`).

**Plextrac variables.** `%%CLIENT_FULLNAME%%`, `%%CLIENT_SHORTNAME%%`, `%%TEAM_NAME%%`,
`%%Author_01%%` and the like in narratives and findings are filled at render time from
the report's custom fields and client (`lib/plextrac-variables.js`). One with no value
is left as written, so the release check holds the document.

### Retest letters

A retest is the same Plextrac report released again, with the fixed findings set to
**Closed**. The retest date isn't stored in any Plextrac field. It is only written in
the **Executive Summary**, and worded differently each time. So on every release,
Claude reads the Executive Summary (`pipeline/client-documents/retest.js`, model
`LOA_RETEST_MODEL`, default `claude-opus-5-5`, using `ANTHROPIC_API_KEY`) and answers:
was it retested, when was the initial assessment, when was the retest, what kind of
test was it and what was tested.

A retested report gets the retest version of the letter:

- **`Date: 21 October 2026`** at the top: the release date, in UK time.
- **Introduction:** "Cognisys Group were engaged by Userled to perform a grey-box
  security assessment of the Userled web application and API. The initial assessment
  was performed between 17 and 26 August 2026, followed by a retest on 5 October 2026
  to verify remediation." The initial dates come from the Executive Summary, else the
  report's Plextrac start and end dates (a red placeholder if neither). If Claude can't
  tell the kind of test or what was tested, the standard "to identify potential
  security vulnerabilities…" wording is kept, followed by both periods.
- **Results:** every finding is counted, Closed ones included. Closed
  (`RETEST_REMEDIATED_STATUSES`) means remediated; every other status is still open.
  "During the initial assessment, Cognisys Group identified 9 issues: 5 Medium and 4
  Low. No Critical or High severity issues were identified. On retest, 8 of the 9
  issues were confirmed as remediated, including all Medium severity issues. 1 Low
  severity issue remains open."
- **CREST line:** "Cognisys Group is a CREST-accredited penetration testing provider."
  ends the Introduction, straight after "…a summary of the results." (`CREST_LINE`).
- **Sign-off:** Ben Reilly, Pentest Delivery Lead, Cognisys Group (`SIGNATORY_NAME`,
  `SIGNATORY_TITLE`), then the CREST logo.

**Dates by month.** Reports now say only which month a test took place in ("followed by
a retest in November 2026"). Claude returns such dates as `YYYY-MM`, and the letter
words the periods by month: "The initial assessment was performed in October 2026,
followed by a retest in November 2026". When the retest is given by month and the
Executive Summary gives no initial dates, the initial assessment is taken from
Plextrac's start and end dates, also worded by month, never exact days next to a month.

A report that wasn't retested gets the standard letter, unchanged. If Claude can't tell
(the call fails, the summary is unclear, no retest date can be read from it, or there is
no Executive Summary), the **standard letter** is made and the release thread says so:
"Letter of Attestation: could not tell whether this report was retested (…), so the
standard letter was made. If it was a retest, the letter needs redoing by hand."

## Following an export in the console (PM2)

Each release writes a trail to the console. Every line starts `Release export` and
carries the `report_id`, so one release can be followed even when several run at once:

```
[INFO] Release export STARTED | client="Acme Corp" | report="Web Application Penetration Test" | client_id=39283 | report_id=277397777 | plextrac="https://cognisys.plextrac.com/client/39283/report/277397777"
[INFO] Release export: Drive folder ready | report_id=277397777 | folder="003. September 2026/Acme Corp" | folder_id="1AbC..."
[INFO] Release export: exporting full report from Plextrac | report_id=277397777 | format="pdf"
[INFO] Release export: full report exported from Plextrac | report_id=277397777 | size="793 KB" | took="41.2s"
[INFO] Release export: full report uploaded to Drive | report_id=277397777 | file="Plextrac Full Report 2026-09-27 14-30-05.pdf" | folder="003. September 2026/Acme Corp" | drive="https://drive.google.com/file/d/.../view"
[INFO] Release export: Executive Summary Report rendered | report_id=277397777 | size="249 KB"
[INFO] Release export: Executive Summary Report uploaded to Drive | report_id=277397777 | file="..." | folder="..." | drive="..."
[INFO] Release export: Executive Summary Report uploaded to Plextrac | client="Acme Corp" | report="Web Application Penetration Test" | client_id=39283 | report_id=277397777 | plextrac="https://cognisys.plextrac.com/client/39283/report/277397777" | file="..." | artifact_id="..."
  ... the same three lines for the Letter of Attestation ...
[INFO] Release export FINISHED | report_id=277397777 | client="Acme Corp" | report="Web Application Penetration Test" | took="44.8s" | drive_files=3 | plextrac_artifacts=2
```

- **Plextrac links:** the start line and every Plextrac upload line name the Plextrac client and report, with a link to the report.
- **Failures:** anything that fails is an `[ERROR] Release export: … FAILED` line with the reason.
- **Problem runs:** a run with problems ends `[WARN] Release export FINISHED WITH PROBLEMS | … | problems=N`.

Useful commands:

```
pm2 logs <app> | grep "Release export"          # every release, live
pm2 logs <app> | grep "report_id=277397777"     # one release
pm2 logs <app> | grep -E "FAILED|WITH PROBLEMS" # only what needs attention
```

The lines carry no timestamp of their own. Start the app with `pm2 start … --time`,
or set `time: true` in the ecosystem file, and PM2 prefixes each line with the time.

## Previewing on a real report

```
node scripts/preview-client-documents.js <clientId> <reportId>                   # both documents → preview/*.pdf
node scripts/preview-client-documents.js <clientId> <reportId> --doc letter-of-attestation
node scripts/preview-client-documents.js <clientId> <reportId> --html            # HTML instead; no WeasyPrint needed
```

A preview does exactly what a release does, except upload anything. For a look at
what a template receives, set `DEBUG_CONTEXT = true` at its top. The letter's debug
page also lists the host rows it read from the Scope narrative.

## Adding or changing a document

Documents are listed in `config/client-documents.js`: a key, a name (the filename
prefix) and a template. A document whose template file is missing is **skipped with
a warning**, so an entry can be added before its template exists.

### What the templates receive

The templates get the variables Plextrac's own export gives them: `REPORT_INFO`,
`CLIENT_INFO`, `FINDINGS` and `FINDING_SUMMARY`. These are **deliberately reduced**
(`pipeline/client-documents/data.js`):

- **`REPORT_INFO` and `CLIENT_INFO`:** only the allow-listed keys (`REPORT_KEYS`, `CLIENT_KEYS`). `REPORT_INFO.export_datetime_us` carries the release time.
- **`FINDINGS`:** each finding's **title, severity and status only** (`FINDING_KEYS`), enough to count them. `FINDING_SUMMARY` holds the counts per severity (every finding, whatever its status). The letter of attestation counts **open findings only**: its template leaves out any finding whose status is in `EXCLUDE_STATUSES` (`["Closed"]`), so "In Process" and a finding with no status still count.

Because this is done in code rather than left to the template, no template edit can
leak a finding write-up into a client document. That includes `DEBUG_CONTEXT`, which
dumps the whole context into the PDF. A template that needs another field must be
given it there, deliberately.

Plextrac's findings list returns each finding as a positional row (`data: [id,
severity, title, status, ...]`). `normaliseFindings` turns these into `{ flaw_id,
severity, title, status }` so the templates can read them.

## How the wrong-folder and double-filing problems are prevented

- **Details captured once.** A release's details (client, report, export time) are captured once, frozen, and passed to every step.
- **One folder for everything.** The Drive folder is resolved once per release, before any upload, and the same folder id is handed to the full report and to every client document. No step looks the folder up for itself.
- **One run per report at a time.** Runs for the same report are serialised, so a webhook delivered twice, or a quick re-release, waits for the first run to finish. Different reports run side by side.
- **No duplicate folders.** Drive allows duplicate folder names, so creating a folder of a given name under a given parent is serialised (`lib/google-drive.js`), and lookups take the oldest folder of a name. Two releases for one client can't create two client folders. If a duplicate exists anyway, everything still lands in the same, original folder. Different clients don't wait for each other.
- **No shared filenames.** Filenames carry the time to the second, and one client folder holds all of that client's reports. Each release therefore claims its timestamp within its folder (`claimFileTime` in `pipeline/report-export.js`). A second report for the same client released in the same second takes the next free second, and all three of its files use it, so each set stays together and distinct. Release uploads also never overwrite a file of the same name.
- **Right report in Plextrac.** Plextrac data and artifact uploads are addressed by the release's own client and report ids. The fetched report must belong to that client, and every uploaded artifact is read back from the report's Artifacts tab.

These locks and claims are in-process. The service runs as a single process; if it is
ever scaled to several, they need to move to MongoDB.

### Many releases at once

Each document renders in its own WeasyPrint process as soon as its data is in, and is
uploaded to Drive and Plextrac the moment it's made. The executive summary and letter
don't wait for the full report's findings and screenshots, and none of the three
waits for another to render (WeasyPrint is single-threaded, so one process per release
would lay them out one after another on one core).

A burst of releases queues rather than piling up. At most `PDF_RENDER_CONCURRENCY`
(default 4) PDF renders run at a time across everything — releases, client merges and
the weekly backup — because each WeasyPrint process uses 100 MB or more. One release
uses up to three; raise it towards the server's core count if memory allows.

`tests/release-stress.test.js` releases 100 reports at once, plus 5 webhooks delivered
twice, across 30 clients with 3-4 reports each. Each report has its own hosts, its own
test accounts and its own mix of finding severities. The test then reads every filed
document back and checks:

- every document holds one report's data, including its hosts and finding counts
- no letter lists test accounts
- every document is in that report's client folder
- each release's three files share a timestamp
- nothing was overwritten or duplicated
- every artifact is on the right report

It runs the real code, including a separate Python renderer process per document on
the real templates. Only Drive and Plextrac are simulated, with random latency so the
releases interleave as badly as possible.

A re-release makes a new set of files with a new timestamp. Nothing is overwritten.

## Setup (Ubuntu)

```
sudo apt install python3-venv libpango-1.0-0 libpangoft2-1.0-0 libharfbuzz-subset0
npm install
npm run setup:renderer        # creates renderer/.venv with the pinned Jinja2 + WeasyPrint
```

## Setup (Windows, for local PDF previews)

`npm run setup:renderer` is Linux-only. On Windows, get Pango from MSYS2 and create the venv by hand (PowerShell):

```
winget install --id MSYS2.MSYS2 -e
C:\msys64\usr\bin\bash.exe -lc "pacman -S --noconfirm mingw-w64-ucrt-x86_64-pango"
[Environment]::SetEnvironmentVariable('WEASYPRINT_DLL_DIRECTORIES','C:\msys64\ucrt64\bin','User')
python -m venv renderer\.venv
renderer\.venv\Scripts\python.exe -m pip install -r renderer\requirements.txt
renderer\.venv\Scripts\python.exe renderer\render.py --check   # in a new terminal; expect "ok": true
```

At startup the service checks the renderer and logs one of these lines:

```
[INFO] PDF renderer ready | python="/var/app/api/renderer/.venv/bin/python" | jinja2="3.1.6" | weasyprint="70.0"
[ERROR] PDF renderer NOT ready — client documents will fail on release until fixed | python="/usr/bin/python3" | reason="WeasyPrint is not installed for /usr/bin/python3 (No module named 'weasyprint') - run `npm run setup:renderer` on this server ..."
```

If the logged `python` isn't `renderer/.venv/bin/python`, the venv doesn't exist. A
half-finished one gives the same error inside the venv. In either case, run `rm -rf
renderer/.venv && npm run setup:renderer`. The interpreter is looked up on every
render, so a fixed venv is used by the next release without a restart. Restart
anyway to get a fresh `PDF renderer ready` line.

Check the Plextrac service account can upload artifacts. Like the report export, this
may need a permission granted to its role:

```
node scripts/inspect-artifacts.js <clientId> <reportId> --test-upload
```

`npm test` includes `tests/renderer.test.js`, which renders both real templates. Its
PDF checks are reported as SKIPPED where WeasyPrint isn't installed.
