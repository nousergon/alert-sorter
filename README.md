# alert-sorter

Puts every alert in one of four places by fixed rules, with no model. The first version only reports: it files nothing.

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
- `report` gets the full result: every alert, open or cleared, with its reason and message. A failed run leaves no report. It quotes alert text, so keep it private.
- `probe_origin`: the `origin` of your regular test alerts. They prove that the log is written and was copied whole.
- `max_gap_hours`: the run fails when the window holds no test alert, or a longer time without one, because a silent or half-copied log looks like good news.
- `alertmanager_url`, optional: also send every alert to this Alertmanager.

It prints one JSON line; its outcome counts are conditions with an open alert. It exits 1 when it fails.

Text in the log that is no readable record may be a lost alert. It is reported as an open `fix-alert` that names its file, and the whole records around it are still sorted.

## Work on it

`npm run check` runs format, lint, types and tests, as CI does. `npm run fix` fixes format.
