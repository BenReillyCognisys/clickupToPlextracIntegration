# Configuration Review Report

A client report for configuration reviews, such as a CIS AWS benchmark review (the
"HL AWS Config. Management Report"). It is made **on demand from the CLI**, never on
release, entirely from the report's live Plextrac data.

```
node scripts/config-review-report.js <clientId> <reportId>                 # → preview/<report Name> Executive Summary Report v<Version>.pdf
node scripts/config-review-report.js https://cognisys.plextrac.com/client/85833/report/864059731
node scripts/config-review-report.js <clientId> <reportId> --posture requires-attention
node scripts/config-review-report.js <clientId> <reportId> --date 2026-10-16 --out reports/
node scripts/config-review-report.js <clientId> <reportId> --html          # HTML instead; no WeasyPrint needed
```

| Option | |
|---|---|
| `--posture <p>` | The Overall Security Posture: `strong`, `moderate`, `requires-attention` or `weak` (`"Requires Attention"` works too). Without it, the posture comes from the finding counts. |
| `--date YYYY-MM-DD` | The issue date on the cover and in section 1.1. Default: today. |
| `--html` | Write the rendered HTML instead of a PDF. |
| `--out <dir>` | Where to write. Default `preview/`. |

The script prints the counts and the posture it used before writing the file:

```
Client:    Smart Pensions
Report:    AWS Cloud Benchmark New Ireland | October 2026
Findings:  0 Critical, 0 High, 8 Medium, 6 Low, 1 Informational
Posture:   Moderate (from the finding counts)
```

The file is named after the full report Name, with "|" written as "-" (Windows filenames cannot contain "|"): `AWS Cloud Benchmark New Ireland - October 2026 Executive Summary Report v1.0.pdf`. The name ends with the version printed on the cover, which is the report's **Version** field (`v1.2`, `Version 1.2` and `1.2` all give `v1.2`), or `v1.0` when that field is blank. Running it again for the same report and version overwrites that file. A new version gets a new file next to the old one.

Nothing is uploaded, either to Drive or to Plextrac.

## Every Published report on a client

`scripts/export-client-config-reviews.js` makes this report for **every Published report** on a client, one after another. Reports in any other status (Draft, QA, Approved, ...) are skipped.

```
node scripts/export-client-config-reviews.js <clientId> --list     # show which reports would be exported, make nothing
node scripts/export-client-config-reviews.js <clientId>            # → preview/<Client>/<report Name> Executive Summary Report v<Version>.pdf, one per report
node scripts/export-client-config-reviews.js https://cognisys.plextrac.com/client/85833
node scripts/export-client-config-reviews.js <clientId> --date 2026-10-16 --out reports/
```

| Option | |
|---|---|
| `--list` | List the client's reports with their status, marking each as `export` or `skip`. Nothing is made. |
| `--date YYYY-MM-DD` | The issue date for every report. Default: today. |
| `--html` | Write HTML instead of PDFs. |
| `--out <dir>` | Where to write. Default `preview/<client name>/`. |

Each report's posture comes from its own finding counts. There is no `--posture` here, because one posture rarely fits every report. If one needs it, re-run that report with `config-review-report.js --posture`. The status is read from the client's report list, or from the report itself when the list doesn't carry it. "Published" is `PLEXTRAC_RELEASED_STATUS` (`config/report-status-permissions.js`). If one report fails, the others are still exported, and the script exits 1 at the end. Two reports with the same Name get the report id added to the second filename, so neither overwrites the other.

## What it contains

Template: `jinja2-export-templates/cognisys-config-review.j2`. It has the same cover, fonts, headings and footer as the Executive Summary Report.

| Section | Filled from |
|---|---|
| Cover | The report **Name** up to the first "\|" (+ " Report"); report custom fields **Version**, **Author 1** and **Author 1 Email**; the issue date, e.g. "16th October 2026" |
| Table of Contents | Fixed; the page numbers are filled in by WeasyPrint |
| 1.1 Introduction | The Plextrac client's name, the issue date, Author 1 / Author 1 Email; "Protection marking: Company confidential" |
| 1.2 Vulnerability Overview | One row: the report **Name** up to the first "\|", and the number of Critical / High / Medium / Low / Info findings on the report now |
| Overall Security Posture | Strong / Moderate / Requires Attention / Weak, with the chosen one highlighted (see below) |
| 2.1 Overview, 2.2 Scope, 2.3 Caveats | The **Overview**, **Scope** and **Limitation** narratives |
| 3. Key Points | One row per finding, most severe first: severity, title and the finding's **Description**, exactly as written in Plextrac |
| 4.1 Consultant Comments | The report's **Executive Summary** narrative, in full. Headings written inside it are printed as unnumbered subheadings. |
| 5. Appendix | Static: severity definitions, likelihood / impact |

Anything missing in Plextrac is printed **in red** rather than left blank: a missing narrative, a blank Author 1, a finding with no description, or a report with no findings.

Every finding is listed and counted, whatever its status, as in the Executive Summary Report. There is one exception. An **Informational** finding that only records good practice, such as "Good Security Best Practices Observed", "Positive Observations" or "Strong Controls In Place", is left out of the Key Points, the counts and the posture. The script prints a `Left out:` line for each one. The rule is `isGoodPracticeFinding` in `pipeline/client-documents/config-review.js`. A title **labelled** as good practice is always dropped, whatever follows the label: "Good Practice: …", "Good Practices Observed: …", "Positive Observation – …", "Good Security Practice - …". This holds even when the rest reads negatively, as in "Good Practice: No Cleartext Traffic Observed". Any other title is dropped only when it is positive (good / best / positive / strong / effective / sound), says something was seen (observed / noted / identified / found / in place / implemented / findings), and has no negative word (not, missing, lack, recommendations, deviations, gaps, issues, improvement, risk, ...). So "Best Practice Recommendations" and "Best Practice Deviations Identified" stay in. A Low or higher finding is never dropped.

## Overall Security Posture

Without `--posture`, the counts decide (`postureFromSummary` in `pipeline/client-documents/data.js`):

| Findings | Posture |
|---|---|
| any Critical | Weak |
| no Critical, any High | Requires Attention |
| no Critical or High, any Medium | Moderate |
| only Low / Informational, or none | Strong |

`--posture` overrides the counts. Use it when the consultant's judgement differs from the counts.

## What the template is given

Each finding goes to the template as its **title, severity, status and description only** (`KEY_POINT_FINDING_KEYS`). Technical details, recommendations, affected assets and screenshots never reach it. Each finding's description comes from its full record (one Plextrac call per finding), because the findings list doesn't include descriptions.

## Changing the template

The template's fonts and logos are inlined base64, copied from `cognisys-exec-summary.j2`. Edit the text and CSS around them directly. For a quick look, render with `--html` and open the file in Chrome; Chrome leaves the contents page numbers blank, but WeasyPrint fills them in. `tests/config-review.test.js` renders the real template.
