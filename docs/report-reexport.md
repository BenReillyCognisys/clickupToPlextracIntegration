# Manual report re-export

`scripts/reexport-report.js` re-makes a report's client documents and files them as if
the report had just been released. The only difference is that the filenames carry the
report's version:

```
Full-Pentest-Report-Tech-Details 2026-10-16 18-21-57 version 1.2.pdf
Executive Summary Report 2026-10-16 18-21-57 version 1.2.pdf
Letter of Attestation 2026-10-16 18-21-57 version 1.2.pdf
```

```
node scripts/reexport-report.js https://cognisys.plextrac.com/client/39283/report/277397777
node scripts/reexport-report.js 39283 277397777 --dry-run
```

| Option | |
|---|---|
| `--version <v>` | use this version instead of the report's **Version** field |
| `--no-drive` | upload to the Plextrac Artifacts tab only |
| `--dry-run` | make the documents and write them to `--out` (default `preview/`); upload nothing |

## What it does

- Reads the report's **Version** custom field (the value on the cover). `v1.2`,
  `Version 1.2` and `1.2` all become `version 1.2`. If the field is empty and no
  `--version` is given, the script stops before making anything.
- Makes the documents from Plextrac's live data, exactly as a release does
  (`pipeline/release-exports.js` → `pipeline/client-documents`), with the same
  `CLIENT_DOCS_*_ENABLED` switches.
- Files them in Drive under `<NNN. Month YYYY>/<Client>/` for the current month, and
  uploads them to the report's Artifacts tab. The artifact description reads
  "... generated automatically on manual re-export (version 1.2)". Earlier files are
  never overwritten. Each export gets its own timestamp.

## What it does not do

No Slack messages and no emails. The release announcement, the empty-field notice and
the report email all live in `pipeline/qa-released.js`, which the re-export never calls,
and the export is given no Slack channel, so even its problem notice isn't posted.
Problems are printed to the console, and the script exits 1.

Code: `pipeline/report-reexport.js`. Tests: `tests/report-reexport.test.js`.

## Replacing a report's PDFs: `scripts/regenerate-pdfs.js`

```
node scripts/regenerate-pdfs.js https://cognisys.plextrac.com/client/84719/report/497715923
```

The same re-export, then the report's old artifacts are removed, so the Artifacts tab
holds only the new full report, executive summary and letter of attestation. It lists
what is on the report and asks before going ahead (`--yes` to skip; it won't run
unattended without it). Other options: `--no-drive`, `--version 1.2`. The Version
field is optional here: without one, the files are named as a release names them.

- The old artifacts are deleted only **after** the new PDFs are attached, so a failed
  render never leaves the report empty.
- If a document isn't attached (it failed, or the release check held it: it then goes
  to Drive and Slack, not Plextrac), the old copy of that document is kept and the rest
  are still replaced. Drive keeps every earlier file either way.
- The documents are **dated 7 days after the report's end date** (Plextrac's end date,
  UK time): the covers and a retest letter's issue date. Filenames, artifact
  descriptions and the Drive folder keep the real time. With no end date, or one that
  won't read, they are dated today and a boxed warning is printed before and after the
  run. A date still in the future is used, with the same warning. A held document
  re-made from its Slack buttons keeps the date it was first made with.
- The release check runs as on release, using the Anthropic API key (roughly 20-40p).
  `RELEASE_QA=false` skips it.

Deleting needs the **Remove artifacts** permission on the API account's Plextrac role
(granted 5 Dec 2026). If it's ever removed, Plextrac answers 403 "Unauthorized!": the
new PDFs are still attached and the old ones are listed as not deleted.
