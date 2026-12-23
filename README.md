# alert-sorter

Puts every alert in one of four places by fixed rules, with no model. It only reports, unless `issues` is set: then each `fix` also gets a GitHub issue that a drafter can work from, and with `person_labels` each `person` gets one that says who must do what.

| Outcome     | When                                                                                                               |
| ----------- | ------------------------------------------------------------------------------------------------------------------ |
| `fix-alert` | The alert itself is wrong: no sender, a sender with no registry row or several, no condition, or no known severity |
| `incident`  | The registry row lists the alert, or the component's other alerts, with `goes_to: incident`                        |
| `fix`       | Its repository takes drafted fixes, and its registry row has `source_paths` and `check`                            |
| `person`    | Everything else, and what the row lists with `goes_to: person`; the reason says which                              |

An alert is open until its sender clears it, or until it has been quiet for `quiet_hours`.

## Use

Needs Node 26.

```
npm ci --omit=dev --ignore-scripts
node src/main.ts config.json 2026-01-02T01:00:00Z
```

The second argument is the time just before the log was copied. The window of `quiet_hours` ends there, so choose the days to copy from the same time.

```json
{
  "log": "/var/lib/alert-sorter/log",
  "registry": "/var/lib/alert-sorter/registry",
  "checks": "/var/lib/alert-sorter/checks",
  "report": "/var/lib/alert-sorter/report.json",
  "quiet_hours": 24,
  "probe_origin": "alert-probe",
  "max_gap_hours": 7,
  "served_repos": ["my-service"]
}
```

- `log` holds one folder for each UTC day in the last `quiet_hours`, named `dt=YYYY-MM-DD`, with JSON records: `{"time": "...", "detail": {...}}`. The run reads these `detail` fields: `origin`, `runtime`, `alert_class`, `source`, `identity_key`, `dedup_key`, `state`, `severity`, `severity_raw` and `body`.
- `registry` holds one YAML file per component, with `component_id`, `owning_repo`, `origin`, `source_paths` and `check`. Its optional `alerts` list names the alerts that are not repaired automatically: `name` (the alert's `alert_class`, or else its `source`; left out, all others; a name that no alert has does nothing), `goes_to` (`incident` or `person`) and `action`, the first step.
- `watchers`, optional: for a unit that reports on other units, a pattern whose first group is the failed unit's name in the alert's `body`, such as `{"watchdog.service": "^failed: (.+\\.(?:service|timer))$"}`. The alert then belongs to the failed unit's component, or stays with the watcher when that unit has no row of its own.
- `checks`, optional: a folder with the newest result of each check at `<check>/latest.json`, for checks that send no alert of their own. The run reads `check_id`, `component_id` (left out, the `check_id`), `status` (`ok`, `attention` or `error`), `ran_at`, `cadence_minutes`, `summary`, `findings` and `acknowledged_reason`. A bad result becomes the alert `check_failed`. A result older than two cadences becomes `check_overdue`, because a check that stopped can't say so; without a `cadence_minutes` only an unreadable `ran_at` makes it overdue. A bad result with an `acknowledged_reason` counts as information. An unreadable result is a `fix-alert`, and a folder without any check result fails the run. A component whose row is `retired` or `disabled` is left out.
- `report` gets the full result: every alert, open or cleared, with its reason, its first step (`action`) when the registry row gives one, and its message. A failed run leaves no report, unless all that failed is an issue. It quotes alert text, so keep it private.
- `probe_origin`: the `origin` of your regular test alerts. They prove that the log is written and was copied whole.
- `max_gap_hours`: the run fails when the window holds no test alert, or a longer time without one, because a silent or half-copied log looks like good news.
- `issues`, optional: see below. Left out, nothing is filed.

It prints one JSON line for the run; its outcome counts are conditions with an open alert. It exits 1 when it fails.

## Issues

```json
"issues": {
  "tracker": "my-org/private-tracker",
  "labels": ["alert", "ready"],
  "person_labels": ["alert-person"],
  "max_new": 20,
  "max_files": 10,
  "dry_run": true
}
```

The run reads `GITHUB_TOKEN`, which needs to write issues in the tracker (to read them, for a dry run) and to read the files of each repository in `served_repos`. Those have the same owner as the tracker. An issue quotes alert text, so keep the tracker private.

One component and condition has one issue for each outcome that is filed:

| Step        | When                                                                                                                         |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `filed`     | An alert is open, or came back after it was cleared, and has no issue                                                        |
| `updated`   | It fired again: the issue's hidden comment gets the new time. The visible text never changes, so no work starts over         |
| `closed`    | It has been quiet for `quiet_hours`, and each check that raised it, if any, now has a good or accepted result in time        |
| `held`      | It has been quiet, but an alert that nobody could read or place may be the same one, or one of its checks has no such result |
| `reopened`  | It fired again after its issue was closed                                                                                    |
| `ruled_out` | It fired again, but a person closed its issue as not planned or as a duplicate                                               |
| `refused`   | Its `source_paths` name no file or more than `max_files`, or an issue can't hold them: the reason says which                 |
| `capped`    | This run already filed `max_new` issues; the most severe go first                                                            |
| `failed`    | GitHub refused a call. The other issues still get theirs, the run exits 1, and the next run tries again                      |

- `labels` go on each new `fix` issue. The first one is how the next run finds it, so give it a label that nothing else uses and never take it off.
- `person_labels`, optional: left out, a `person` alert gets no issue. Given, each one gets an issue with these labels, and the first one finds it again, as above. It has no files or checks, because nobody drafts it: it says what fired, the first step (`action`) from the registry row, why it went to a person, and the alert text. It is filed, updated, closed and capped like any other, and `refused` never applies.
- A `fix` issue and a `person` issue for the same condition are two issues: the hidden comment says `"outcome": "person"` on the second, and the run finds an issue by component, condition and that outcome. So when a row moves an alert from one to the other, the new outcome gets its own issue and the old one closes once it has been quiet.
- `dry_run` decides all of this and writes nothing to GitHub. The report's `steps` then hold what it would file.

Each step is one JSON line in the run's output and one entry in the report's `steps`.

Text in the log that is no readable record may be a lost alert. It is reported as an open `fix-alert` that names its file, and the whole records around it are still sorted.

## Work on it

`npm run check` runs format, lint, types and tests, as CI does. `npm run fix` fixes format.
