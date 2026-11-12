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
