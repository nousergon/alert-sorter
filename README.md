# alert-sorter

Puts every alert in one of five places by fixed rules, with no model. It only reports, unless `issues` is set: then each `fix` also gets a GitHub issue that a drafter can work from.

| Outcome     | When                                                                                                               |
| ----------- | ------------------------------------------------------------------------------------------------------------------ |
| `fix-alert` | The alert itself is wrong: no sender, a sender with no registry row or several, no condition, or no known severity |
| `incident`  | The registry row lists the alert, or the component's other alerts, with `goes_to: incident`                        |
| `fix`       | Its repository takes drafted fixes, and its registry row has `source_paths` and `check`                            |
| `person`    | The row lists the alert with `goes_to: person`, or its wait was refused: a rule says a person decides              |
| `unrouted`  | No rule says who handles it: its repository takes no drafted fixes, or its row lacks `source_paths` or `check`     |
| `waiting`   | The registry row lists the alert with a `wait_until` that has not passed; the reason gives the date and why        |

An alert is open until its sender clears it, or until it has been quiet for `quiet_hours`.

## Event delivery

With Telegram configured, the event handler sends an alert log message only when its detail has `handed_over: true`. The sender handles deduplication and cooldown before handing it over. The handler looks up `alert_class` or, if absent, `source` in the alarm send index. A `page` buzzes unless the alert is cleared. A `silent` entry always sends quietly and only `stored` suppresses delivery. If the index or entry is missing or invalid, the handler pages and logs the reason in `delivery_rule`.

The message is the `body`, or the component, condition and severity for a blank body. A shortened message ends in `…` within 4,000 characters. The handler passes `parse_mode` to Telegram only for `HTML` or `Markdown`. If Telegram returns HTTP 400 for a formatted message, the handler retries once as plain text under the same receipt. Alarms always use plain text. A receipt keyed by source and event ID prevents a replay from sending again. A claim without an answer stays `unknown`.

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
  "incidents": "/var/lib/alert-sorter/incidents.json",
  "report": "/var/lib/alert-sorter/report.json",
  "quiet_hours": 24,
  "probe_origin": "alert-probe",
  "max_gap_hours": 7,
  "served_repos": ["my-service"]
}
```

- `log` holds one folder for each UTC day in the last `quiet_hours`, named `dt=YYYY-MM-DD`, with JSON records: `{"time": "...", "detail": {...}}`. The run reads these `detail` fields: `origin`, `runtime`, `alert_class`, `source`, `identity_key`, `dedup_key`, `state`, `severity`, `severity_raw` and `body`.
- `registry` holds one YAML file per component, with `component_id`, `owning_repo`, `origin`, `source_paths` and `check`. Its optional `alerts` list names the alerts that are not repaired automatically: `name` (the alert's `alert_class`, or else its `source`; left out, all others; a name that no alert has does nothing), `goes_to` (`incident` or `person`) and `action`, the first step. An entry may instead be a known wait: `wait_until` (a UTC date, `YYYY-MM-DD`) and `reason` (required), for an alert whose cause is known and ends by a date, such as old data that ages out of a window. See below.
- `units`, optional, names one JSON file made with `aws logs filter-log-events` from the server's logs. Each entry in `events` has a millisecond `timestamp` and a JSON string `message` whose `body` holds the systemd journal fields. Each service with a systemd unit failure in the window raises one `unit_failed` alert unless its component already has an open fault from another source. A scheduled restart alone does not count. An empty list is fine. A missing, partial or unreadable export raises one `unreadable unit log` alert and holds open `unit_failed` issues.
- `units_alarm`, optional, names the CloudWatch alarm for all failed services and requires `units`. When the unit log is readable and the alarm appears in the inventory, the run keeps its records as information in the catalog and clears any earlier fault for that alarm. A missing, partial or unreadable log leaves the alarm active. This setting does not affect delivery by the event handler.
- `watchers`, optional: for a unit that reports on other units, a pattern whose first group is the failed unit's name in the alert's `body`, such as `{"watchdog.service": "^failed: (.+\\.(?:service|timer))$"}`. The alert then belongs to the failed unit's component, or stays with the watcher when that unit has no row of its own. When that component also has an open alert of its own, the watcher's alert is the same fault: it joins that alert's item and issue, and the report marks it with `folded_from`.
- `checks`, optional: a folder with the newest result of each check at `<check>/latest.json`, for checks that send no alert of their own. The run reads `check_id`, `component_id` (left out, the `check_id`), `status` (`ok`, `attention` or `error`), `ran_at`, `cadence_minutes`, `summary`, `findings` and `acknowledged_reason`. A bad result becomes the alert `check_failed`. Each finding may carry `condition`, a short name such as `agent_failed`, `rate_limited` or `unfunded`: a bad result then raises one alert per condition instead, named after it so that a registry row's `alerts` can route it, with `<check_id>:<condition>` as its identity and only that condition's findings in its text. Findings without a `condition` still make one `check_failed`. A result older than two cadences becomes `check_overdue`, because a check that stopped can't say so; without a `cadence_minutes` only an unreadable `ran_at` makes it overdue. A bad result with an `acknowledged_reason` counts as information. An unreadable result is a `fix-alert`, and a folder without any check result fails the run. A sender is found by one rule for every source: its key (`component_id`, `systemd_unit`, `cloudwatch_alarm` and the others), then the same name spelled with `-` or `_`, without `.service` or `.timer`, or given as a whole key (`component_id=x`). A row's names are its `component_id`, `alias_ids`, its `origin` unit, the alarms its `alert_channel` names and its `alerts` entry names. A sender no row matches keeps its own name and is counted as `unmatched` on the run's line. A row that is `retired` or `disabled` gives no fault, and a row in service of the same name hides it: its alerts close the component's open episodes in the catalog as `retired`.
- `incidents`, optional: the incident record list, one JSON file: `{"generated_utc": "...", "rows": [...]}`. The run reads each row's `id`, `sev` (`SEV1` to `SEV4`), `state`, `summary` (else `title`), `url`, `age_days` and `age_limit_days`. Each row whose `state` is not `closed` becomes the alert `open incident` of the component `incident records`, with the row's `id` as its identity, and goes to `incident`: it has its own issue in the incident process, so it is never filed. `SEV1` and `SEV2` are `critical`, `SEV3` is `error` and `SEV4` is `warning`; any other `sev` is a `fix-alert`. The message gives the sev, the summary and the url, and says when `age_days` is past `age_limit_days`. A list that can't be read, has a row without an `id`, or was written more than `max_gap_hours` before the run's time is a `fix-alert` of its own, because an empty or old copy looks like good news. The run's line then gives `incident_records` as `null`, else the number of incidents read.
- `report` gets the full result: every alert, open or cleared, with its reason and message. A failed run leaves no report, unless all that failed is an issue. It quotes alert text, so keep it private.
- `probe_origin`: the `origin` of your regular test alerts. They prove that the log is written and was copied whole.
- `max_gap_hours`: the run fails when the window holds no test alert, or a longer time without one, because a silent or half-copied log looks like good news.
- `issues`, optional: see below. Left out, nothing is filed.

It prints one JSON line for the run; its outcome counts, `waiting` among them, are conditions with an open alert. It exits 1 when it fails.

## Known waits

```yaml
alerts:
  - name: stale_rows
    wait_until: "2027-01-05"
    reason: rows from before the fix age out of the 7-day window
```

- The wait lasts through the end of `wait_until` in UTC: a run at or after 00:00 UTC the next day no longer sees the entry.
- Until then an alert that the entry matches (by the same names as the others: the class, then the source, then the entry without a name) is `waiting`. It is never filed, and an issue it already has is neither updated nor closed by it: the issue is left as is, and closes as usual only once the alert has been quiet for `quiet_hours`.
- A wait entry only waits: it has no `goes_to` or `action`, and any given are not used. After its date the alert is placed as if the entry were not there, so it can become a `fix` and be filed. Where no fix can be drafted (a repository that is not served), it goes to a `person` instead of `unrouted`, and the run's line lists it in `ended_waits` as `component/condition`. The caller should fail on a non-empty list, so the end of a wait is never silent.
- `rows` in the configuration adds, by `component_id`, `alerts` entries and `alias_ids` names to rows whose own file can't be changed, such as those of a repository that is frozen until it is archived. Entries follow the row's own; names let a sender that spells the component otherwise (an alarm, a check id) find its row. The run's line lists the ones that match no row in `unused_config_rows`; delete them with the repository.
- The run's line also lists `unreached`: entries, as `component/name`, whose alert reaches nobody. Only a `fix` is filed; a `silent` alert is shown nowhere; a `stored` one is shown only on the console's fault list, which is enough for a person's alert but not for an incident. So the list holds every handled entry that is `silent`, and every `incident` entry that is `stored`. Send it, or let it be filed as a fix. The caller should fail on a non-empty list.
- `person` and `incident` are classifications: the sorter itself notifies nobody. Whether a person hears of the alert is the send gate's `send`, read by the sender.
- A wait that ends more than 30 days after the run's time, has no `reason`, or has no real date is refused, so that a wait can't become a mute: the alert is a `person`, and its reason says the wait was refused and why.

## Issues

```json
"issues": {
  "tracker": "my-org/private-tracker",
  "labels": ["alert", "ready"],
  "person_labels": ["needs-review"],
  "max_new": 20,
  "max_files": 10,
  "dry_run": true
}
```

The run reads `GITHUB_TOKEN`, which needs to write issues in the tracker (to read them, for a dry run) and to read the files of each repository in `served_repos`. Those have the same owner as the tracker. Issues quote alert text and the log may hold private text, so the tracker must be a private repository.

With `units` set, a new issue for a systemd service or timer quotes the last 50 lines of the service's newest failed run in the full export, up to 6,000 characters. A template uses the instance that failed last. Only lines with the failure's invocation ID count, up to the time of failure. They include systemd's messages about the service if the service itself wrote output. A failure without an invocation ID or a run without service output counts as a missing log. When an issue reopens, the comment gets the new log and the labels stay as they are. If the log is missing, the issue or comment says a person has to look. The step gets `log: "missing"` and the run's line counts these filings and reopenings in `log_missing`.

One component and condition has one issue. When several conditions of one component with a systemd service are open, the first one's issue holds the others back from being filed or reopened, for as long as its own alert is open too. An issue whose write failed in this run holds nothing back. Issues that are already open stay. A finding (only warnings, raised by a check) is no failed service: it is never held back this way and holds nothing back.

| Step        | When                                                                                                                         |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `filed`     | An alert is open, or came back after it was cleared, and has no issue                                                        |
| `updated`   | It fired again: the issue's hidden comment gets the new time. The visible text never changes, so no work starts over         |
| `closed`    | It has been quiet for `quiet_hours`, and each check that raised it, if any, has a result in time that no longer raises it    |
| `closed`    | A later good check cleared every `unit_failed` firing for the issue and none flapped. The issue closes immediately           |
| `held`      | It has been quiet, but an alert that nobody could read or place may be the same one, or one of its checks has no such result |
| `held`      | It would be filed or reopened, but another open issue covers its service: the reason names that issue                        |
| `reopened`  | It fired again after its issue was closed                                                                                    |
| `ruled_out` | It fired again, but a person closed its issue as not planned or as a duplicate                                               |
| `refused`   | Its `source_paths` name no file or more than `max_files`, or an issue can't hold them: the reason says which                 |
| `capped`    | This run already filed `max_new` issues; the most severe go first                                                            |
| `failed`    | GitHub refused a call. The other issues still get theirs, the run exits 1, and the next run tries again                      |

- `person_labels` is an optional list of labels for a person, empty by default. A new issue with a missing log gets only the first of `labels` and the labels in `person_labels`. Keep labels that start a program out of both the first position and `person_labels`.
- Otherwise all `labels` go on each new issue. The first one is how the next run finds it, so give it a label that nothing else uses and never take it off.
- `dry_run` decides all of this and writes nothing to GitHub. The report's `steps` then hold what it would file.

Each step is one JSON line in the run's output and one entry in the report's `steps`.

Text in the log that is no readable record may be a lost alert. It is reported as an open `fix-alert` that names its file, and the whole records around it are still sorted.

## Catalog

Optional sources and catalog settings:

- `alarms`: one JSON file with the output of the cloud's DescribeAlarms (`MetricAlarms`, `CompositeAlarms`) and DescribeAlarmHistory (`AlarmHistoryItems`, of the types `StateUpdate` and `Action`) for the window. Each change to `ALARM` is an alert named after the alarm, a change to `OK` clears it, and no data is information. An alarm still in `ALARM` from a change before the window is an open alert too. The alarm belongs to the registry row whose `alert_channel` names it, as `cloudwatch-alarm:<name>` or `cloudwatch:<name>`; without one, it is a `fix-alert`. A file without an alarm fails the run.
- `crucible`: a folder of Crucible alert records, one JSON file per incident, at `<trading day>/<incident>.json`; other files, such as send markers, are skipped. A record last observed in the window is the alert `crucible <condition>` of its failed job, or of `crucible alerts` when the page names several. A deliberate exercise (`synthetic`) is information. A folder without a record fails the run.
- `receipts`: a folder where the caller copies the handler's Telegram receipts. A missing folder fails the run. For each matching receipt, `sent_to.telegram` is `true` for accepted, `false` for rejected and `null` for an unreadable or unsettled receipt. Only `true` counts as delivered. Other channels stay as the sender reported them. With no receipt or no `receipts` setting, all the sender's channels stay unchanged.
- `catalog`: a folder that gets the run's catalog files, `faults.ndjson`, `events.ndjson` and `run.json`, for the loader (`nousergon_lib.alerts_catalog` in nousergon-lib, which owns the tables and how a run is loaded). Their fields, the upload layout and the compatibility rule are the contract in [docs/catalog-format.md](docs/catalog-format.md), which a test holds the writer to.

The run's line gives `undelivered`: open faults whose treatment reaches no one, because no issue is open for a `fix`, no page is known for an `incident`, or the treatment is `person`, `unrouted` or `fix-alert`, which have no destination yet. It also counts `unrouted` and `unmatched` senders. A dry run opens no issue, so its `fix` faults count too, unless an issue that is already open covers them. A failed catalog write fails the run.

## Event handler

On Node 26, run `npm run package` to build `dist/alert-sorter.zip`, or `npm run package -- path/to/handler.zip` to choose the output file.
For each event, the packaged handler reads one S3 snapshot at `ALERT_SORTER_SNAPSHOT_BUCKET` and `ALERT_SORTER_SNAPSHOT_KEY`. The function's Node runtime supplies `@aws-sdk/client-s3`.

## Work on it

`npm run check` runs format, lint, types and tests, as CI does. `npm run fix` fixes format.
