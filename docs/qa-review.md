# Automated QA (Plextrac → Claude → Plextrac) and the release check

The AI QA reads a whole report the way the client will, and corrects what a client
should never see: template remnants, wrong client names, narrative issue counts that
disagree with the findings, typos, half-finished sentences, prose that contradicts the
report's own data, and a Report Title that doesn't match the testing described. It
never changes a finding's severity, CVSS, status, assets, tags, technical details or
any custom field other than Report Title. Anything it isn't sure of, it flags for the
author instead of editing.

Before any edit, the whole report is backed up (.ptrac and JSON) to Drive. Every edit
can be reverted individually or all together, from Slack, the SFE **QA Edits** page,
or the command line.

When the report is released, the release check reads the finished PDFs before any of
them reach the client. A document with a problem is **held**: it is filed in Drive, kept
off Plextrac, and posted in the release thread with the reasons and buttons.

| When | What runs | Where the results go |
|---|---|---|
| Report → **Ready For Review** (`PLEXTRAC_QA_STATUS`) | First round: the full review, edits made | #pt-first-round-qa, in the report's thread |
| Report → **In Review** (`PLEXTRAC_QA_SECOND_STATUS`) | Second round: re-checks only the fields changed since the last run, plus the Executive Summary and Issue Matrix (whose counts depend on the findings) | the second-round announcement's thread in #pt-second-round-qa |
| `/qa <report link>` in Slack, or **Run QA** in SFE | Ad hoc, apply or check-only | the channel `/qa` was used in (SFE: `SLACK_ADHOC_QA_CHANNEL`, else first-round QA) |
| Report → **Published** | The release check on the three PDFs (no Plextrac edits) | the release announcement's thread |

`QA_MODE=check` makes every automatic run report-only. Runs for the same report never
overlap: a webhook run and a `/qa` run take turns.

## A run, step by step (`pipeline/qa-review/run.js`)

1. **Read** the report, the client record and every finding in full.
2. **Deterministic checks.** Empty custom fields (the submitter is @-mentioned, as
   before). `%%VARIABLES%%` that nothing can fill are flagged. Variables that can be
   filled are filled at render time (see [client-documents.md](client-documents.md)).
3. **Review** (`review.js`, Claude Opus 5.5). It gets the narratives, each finding's
   description and recommendations, the Report Title, and the technical details and
   references as read-only context. It also gets the facts: client name, finding counts
   (every finding counts, Draft and Closed included), severities, and Report Title. It
   returns edits, flags, and plain-English suggestions for the Executive Summary. The
   suggestions are posted in Slack and never applied.
4. **Code guards** (`guards.js`) on every edit. An edit is rejected if:
   - Its text isn't found verbatim exactly once. Replace-all is allowed only for remnants,
     names and typos, and only when reversible.
   - It changes markup, an image, a `%%VARIABLE%%`, the name Cognisys, or a technical
     token (IP, URL, hostname, CVE, CWE, version, port, code).
   - It adds a severity word that contradicts the finding's own severity.
   - It removes more than half of a sentence.
   - It is in a standard section (Methodology, Disclaimer, Confidentiality Notice,
     Limitation: `QA_STANDARD_SECTIONS`) and is anything but a remnant, name or typo fix.
5. **Independent check** (`verifyEdits`, a second Claude read) of every edit that
   passed the guards. If either the guards or the check rejects an edit, it isn't made,
   and it is listed as "considered but not made".
6. **Backup, then write** (`backup.js`, `apply.js`). Backups go under
   `QA_BACKUP_DRIVE_FOLDER_ID/QA backups/<client>/<report>/`. If the backup fails, no
   edits are made. Each field is written only if it still holds what QA read. Findings
   are written as the full object. A finding with a hyphenated tag is skipped, because
   Plextrac's save would rewrite the tag.
7. **Record** (`lib/qa-run-store.js`, MongoDB `qa_runs`, `qa_edits`, `qa_fields`,
   `qa_flags`). Every edit is stored with its before and after text, each edited field's
   original and expected text, the field hashes for the next round, and the real cost.
8. **Slack** (`slack-report.js`): a summary showing cost, backup link, Revert all and
   Open in SFE. Then each edit with its own Revert button, the flags, the suggestions,
   and the edits not made.

In the second round, an edit a person has reverted, or whose text they have since
rewritten, is never proposed again.

**Cost.** Opus 5.5 throughout, with a hard cap of `QA_COST_CAP_GBP` (default £1.50)
per run. Reaching the cap stops the run and nothing unverified is written. The
calibration on Usercentrics (11 findings) cost £0.18 for the QA and £0.25 for the
release check.

## Reverting

A revert puts QA's change back. If the field has changed since QA wrote it, the revert
is **refused** and you're shown the field before QA, after QA, and now. **Force**
overwrites the later change. Nothing is lost either way: the full report is in the
backup taken before QA edited it.

- **Slack:** the Revert button on each edit, Revert all on the summary. Both need your
  Slack email to match a Plextrac user, and both are posted in the thread.
- **SFE → QA Edits:** every run, with its edits, flags and suggestions. Revert one, revert
  all, or start a run. Open to all portal roles. The portal records the signed-in user.
- **CLI:** `node scripts/qa-revert.js list <reportId>`, `edit <editId> [--force]`,
  `run <runId> [--force]`.

## The release check (`pipeline/release-qa/`)

On release, all three documents are made first (`pipeline/release-exports.js`) and then
checked together:

1. **Deterministic checks** (`checks.js`) on each PDF's text, as WeasyPrint laid it out:
   - Unfilled placeholders such as `(TOTAL ISSUE COUNT)`, and `%%VARIABLES%%`.
   - Template text, Lorem Ipsum, Jinja left in, and `[INSERT …]` notes.
   - A letter whose counts disagree with the findings.
   - A standard letter for a report with **no findings**. This is always held until a
     person approves the clean-result wording.
   - Prose issue counts that disagree with the findings are *suspects*: Claude confirms
     or dismisses them.
2. **Claude reads the documents as the client** (Opus 5.5). It sees the Executive
   Summary and the Letter of Attestation as PDFs, page images included, and the full
   report as text, with the facts. Its blockers hold a document only when the text it
   quotes really is in that document. Where the problem is in the report's own text,
   it locates the fix in Plextrac.
   Only what would mislead or embarrass in front of the client holds a document:
   placeholders or filler, a wrong or another organisation's name, counts or severities
   that disagree, an empty or cut-off section, a contradiction about a finding's
   severity, which findings exist or the type of test. Everything else (a date in
   evidence, an off-by-one cross-reference, wording) is a note in the thread.
3. **Per document:**
   - **Passed:** filed in Drive and on Plextrac, as before.
   - **Held:** filed in Drive under `<release folder>/Held - not sent to the client/`,
     **not uploaded to Plextrac**, and recorded in MongoDB `release_holds`.

The release thread then gets the reasons and these buttons (`routes/slack-interactions.js`):

| Button | Who | What |
|---|---|---|
| Re-check & publish | anyone with a Plextrac account | re-renders the held documents (after you've fixed Plextrac), checks them again, and publishes what passes |
| Apply fix | anyone with a Plextrac account | takes a backup, makes the edit in Plextrac (recorded as a QA run, round "release", so it can be reverted), re-renders all three documents, checks them, publishes, and removes the superseded Plextrac artifacts; Drive keeps both copies |
| Publish anyway | Ben, Punit, Alice (`RELEASE_OVERRIDE_EMAILS`) | the held PDF goes onto Plextrac unchanged |
| Approve clean-result letter | Ben, Punit, Alice | the letter says "Cognisys Group did not identify any security issues", then is re-checked and published |

If Claude can't be reached, the deterministic checks still decide, unconfirmed prose
count suspects hold, and the thread says so. If the check can't run at all, every
document is held. `RELEASE_QA=false` turns the check off, and each document is then
filed the moment it's made, unchecked, as before. `RELEASE_QA_AI=false` keeps only the
deterministic checks.

## Slack app setup

- **Interactivity & Shortcuts:** on, Request URL `https://<host>/slack/interactions`.
- **Slash command** `/qa`: Request URL `https://<host>/slack/commands`, usage hint
  `<Plextrac report link> [check]`.
- **Scopes:** `chat:write`, `users:read`, `users:read.email` (to match Slack users to
  Plextrac users), and `reactions:write` (already used).
- The bot must be in any channel where `/qa` is used.

### Pre-integration reports (no CUID mapping)

Reports created before the ClickUp integration have no row in `task_mappings`. For those,
the webhook's `text` field must be `%CLIENT_NAME%||%REPORT_NAME%`. The handler resolves
the IDs by name (`lib/plextrac-lookup.js`), runs QA as normal, and skips the ClickUp
sync.

## Dry runs and calibration

`node scripts/qa-dry-run.js <report link | clientId:reportId> [...]` runs the QA in
check mode, makes the three documents locally and runs the release check. Every
Plextrac, Drive and Slack write is blocked in that process
(`pipeline/qa-review/dry-run.js`). Output is the PDFs, `dry-run.json` and a
`summary.md`. It spends API credit, about 40–60p a report.

## Settings (`.env`)

| Variable | Default | |
|---|---|---|
| `ANTHROPIC_API_KEY` | | billed API key (a Claude subscription doesn't work server-side) |
| `QA_AI_MODEL` | `claude-opus-5-5` | |
| `QA_COST_CAP_GBP` | `1.5` | hard cap per run |
| `QA_GBP_PER_USD` | `0.79` | for the £ shown in Slack and SFE |
| `QA_MODE` | `apply` | `check` = automatic runs edit nothing |
| `QA_SECOND_ROUND_AI` | on | `false` = second round only checks empty fields |
| `QA_BACKUP_DRIVE_FOLDER_ID` | `PLEXTRAC_BACKUP_DRIVE_FOLDER_ID` | where the pre-edit backups go |
| `QA_STANDARD_SECTIONS` | Methodology, Disclaimer, Confidentiality Notice, Limitation(s) | narratives where only remnants, names and typos are fixed |
| `RELEASE_QA` | on | `false` = no release check |
| `RELEASE_QA_AI` | on | `false` = deterministic release checks only |
| `RELEASE_OVERRIDE_EMAILS` | Ben, Punit, Alice | who can Publish anyway / approve a clean-result letter |
| `SLACK_ADHOC_QA_CHANNEL` | first-round QA channel | where SFE-started runs post |
| `SLACK_RELEASE_QA_CHANNEL` | | where a held re-export with no release thread posts |
| `SFE_QA_EDITS_URL` | `SECURE_PORTAL_URL/dashboard/qa-edits` | the Open in SFE button |

## Files

- `pipeline/qa-review/index.js`: first round (`runQaReview`), and `runQaIntoThread` for the second round, `/qa` and SFE
- `pipeline/qa-review/run.js`: one run (read → checks → review → guards → verify → backup → write → record)
- `pipeline/qa-review/review.js`: the Claude review and the independent verification
- `pipeline/qa-review/guards.js`: what an edit may and may not change
- `pipeline/qa-review/targets.js`: the editable fields, and how they're read and written back
- `pipeline/qa-review/apply.js`: writing to Plextrac, field by field, only if unchanged
- `pipeline/qa-review/backup.js`: the .ptrac and JSON backup before editing
- `pipeline/qa-review/revert.js`: reverting an edit or a run, with conflicts
- `pipeline/qa-review/slack-report.js`: the thread messages and Revert buttons
- `pipeline/qa-review/dry-run.js`, `scripts/qa-dry-run.js`: read-only runs
- `pipeline/qa-review/empty-fields.js`: the empty-custom-field check
- `pipeline/release-qa/checks.js`, `index.js`, `release.js`: the release check, holds and their actions
- `lib/ai-client.js`: metered Claude calls (cost cap, real cost)
- `lib/issue-counts.js`: counting findings and reading counts written in prose
- `lib/plextrac-variables.js`: `%%VARIABLES%%` and their values
- `lib/qa-run-store.js`: MongoDB records of runs, edits, fields, flags and holds
- `lib/slack-actor.js`: Slack user → Plextrac user, and the override list
- `routes/slack-interactions.js`: Slack buttons
- `routes/slack-command.js`: `/qa`
- `routes/qa-edits.js`: the SFE portal's API (`X-API-Key` = `BREAK_SERVICES_API_KEY`)
- `scripts/qa-revert.js`: command-line reverts
- `tests/qa-run.test.js`, `tests/qa-review.test.js`
