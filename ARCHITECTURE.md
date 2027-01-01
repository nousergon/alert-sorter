# Architecture

One row per module. A new module adds its row.

| Module                      | The one thing it owns                                                                           |
| --------------------------- | ----------------------------------------------------------------------------------------------- |
| `src/main.ts`               | One run: read the settings, sort, file, write the report, log one line, exit 1 on failure       |
| `src/log.ts`                | Reading alert records from the log folder                                                       |
| `src/units.ts`              | Counting failed systemd invocations per service and finding output from the newest failed run   |
| `src/checks.ts`             | Turning a bad or overdue check result into an alert record                                      |
| `src/incidents.ts`          | Turning each incident that is not closed, or a list that can't be trusted, into an alert record |
| `src/registry.ts`           | Which component sent a record                                                                   |
| `src/alarms.ts`             | Reading the cloud alarm inventory and turning changes and ongoing alarms into alert records     |
| `src/crucible.ts`           | Turning each Crucible alert record seen in the window into an alert record                      |
| `src/catalog.ts`            | The catalog rows a run writes, events and fault episodes, and how many open faults reach no one |
| `src/sort.ts`               | The rules that give each alert one outcome, and what the report gets                            |
| `src/issues.ts`             | One GitHub issue for each component and condition whose fix can be drafted                      |
| `src/write-event-inputs.ts` | Writing the config, registry YAML and send index as one version-1 snapshot to stdout            |
| `src/snapshot.ts`           | Loading one S3 rules snapshot into temporary files for each event                               |
| `src/parameter.ts`          | Reading one secret setting from the parameter store                                             |
| `src/telegram.ts`           | Sending Telegram messages with Parameter Store settings and keeping S3 receipts                 |
| `scripts/package.sh`        | Building the reproducible event handler zip with its production dependencies                    |

With an alarm file, the hourly run checks every alarm name against the registry, even when actions are off. `alarms_without_row` lists the sorted names with zero or several matches in the report and gives their count in the log. The sorter raises one `alarm_without_row` warning until every alarm has one match, then sends a clear.

With issue filing configured, the sorter raises one `repair_refused` warning in the same run. Each line names a refused component, condition and reason. Capped and held issues do not count. When there are no refusals, the sorter sends a clear unless an unreadable record, unit export or repository tree could have hidden a refusal. In that case it holds the warning issue and defers quiet catalog closes.

## What it leaves to others

- The caller copies the alert log, the check results, the incident list, Crucible's alert records and the registry to local folders, for example with `aws s3 sync`, and writes the cloud alarms to a file with the `aws` command. So the hourly run needs no cloud library and no cloud credentials.
- The caller loads the catalog rows into PostgreSQL under its own credential, with the loader that owns the tables (`nousergon_lib.alerts_catalog` in nousergon-lib). So this program needs no database library and never holds that credential.

The event handler reserves each delivery with an S3 conditional write (`If-None-Match: *`). An unsettled claim counts as unknown because Telegram may have received the message.

For the hourly run, an issue's hidden comment holds which alert it is for and when that last fired. The catalog's fault table records each fault's episodes too, but the run does not read them back yet.

## Why it files the issues itself

Alertmanager with [alertmanager-to-github](https://github.com/pfnet-research/alertmanager-to-github) was tried first. Both are built to run all the time, and this is a job that starts a few times a day.

- A new Alertmanager has no memory of an alert that it sent before, so it never reports that alert's end, and the issue stays open.
- alertmanager-to-github reopens an issue that a person closed as not planned, rewrites the whole issue at each notice, opens an issue for the end of an alert that never had one, and has no cap.

An API client library would replace one short function.
