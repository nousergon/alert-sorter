# Catalog file format

Each run with a `catalog` folder writes three files there. The workflow that runs the sorter uploads them to `<prefix>dt=<day>/<run time>/`, where `<day>` is the run's UTC date (`YYYY-MM-DD`) and `<run time>` its UTC time. It uploads `complete` last. A folder without `complete` is an upload that stopped part-way, and the loader skips it. The loader is `nousergon_lib.alerts_catalog` in nousergon-lib. It owns the tables and loads each run once, whole or not at all.

The tables below are the contract. `test/catalog-format.test.ts` builds runs with the writer in `src/catalog.ts` and fails when a row's fields or their types differ from these tables.

**Compatibility.** A field may be added: the loader ignores a field it does not read. Renaming or removing a field, or changing its type, needs the loader changed first.

**Types.** A _time_ is an ISO 8601 UTC time with milliseconds, such as `2026-01-02T03:04:05.000Z`. A _date_ is `YYYY-MM-DD`. _Null_ says whether the value can be `null`. _Present_ says whether the field is in every row or only in some.

## faults.ndjson

One JSON object a line: what this run saw of one episode of a fault. An episode opens with a record while none of the fault's alerts is open. It closes when the last of them is cleared, so an alarm that clears and fires again in one window is two episodes. The loader joins each episode to the stored one it overlaps, or opens a new one.

| Field          | Type                                                                   | Null | Present | Meaning                                                                                            |
| -------------- | ---------------------------------------------------------------------- | ---- | ------- | -------------------------------------------------------------------------------------------------- |
| `component`    | text                                                                   | no   | always  | The registry row's `component_id`, or the sender's own name when no row matches                    |
| `condition`    | text                                                                   | no   | always  | The alert's condition, such as `check_failed` or an alarm's name                                   |
| `opened_at`    | time                                                                   | no   | always  | The episode's first record                                                                         |
| `last_seen_at` | time                                                                   | no   | always  | Its last record in the window                                                                      |
| `state`        | one of `open`, `closed`                                                | no   | always  | Whether its last open alert was cleared in the window                                              |
| `treatment`    | one of `incident`, `fix-alert`, `waiting`, `fix`, `person`, `unrouted` | no   | always  | The sorter's outcome. When the fault's alerts went to several places, the first in this order wins |
| `work_link`    | text                                                                   | yes  | always  | The open issue of a `fix`, or the page of an `incident`                                            |
| `wait_until`   | date                                                                   | yes  | always  | The latest date that a `waiting` fault waits until                                                 |
| `closed_at`    | time                                                                   | yes  | always  | When it closed in the window                                                                       |
| `close_reason` | one of `cleared`                                                       | yes  | always  | Why it closed in the window                                                                        |

## events.ndjson

One JSON object a line: each record the run read, once. A record read twice is stored once, by `source` and `source_id`.

| Field       | Type   | Null | Present | Meaning                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------- | ------ | ---- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `source`    | text   | no   | always  | Where it was read: `alert log`, `checks`, `cloudwatch`, `incidents`, `units` or `crucible`                                                                                                                                                                                                                                                                                                                  |
| `source_id` | text   | no   | always  | Its identity within the source: the bus event's id (or a digest of a record without one), `<condition>:<check>@<time>` for a check result, `<condition>:<check>:<condition>@<time>` for a check's finding (the loader matches a finding's episodes by this shape), `<incident>:<state>`, `<alarm>@<time of the change>`, a Crucible record's `alert_id` or `<condition>:<identity>@<time>` for the unit log |
| `seen_at`   | time   | no   | always  | When it happened                                                                                                                                                                                                                                                                                                                                                                                            |
| `component` | text   | no   | always  | Its fault's component, or its sender's for information                                                                                                                                                                                                                                                                                                                                                      |
| `condition` | text   | no   | always  | The sender's own condition, `unnamed` when it gave none                                                                                                                                                                                                                                                                                                                                                     |
| `severity`  | text   | no   | always  | The severity the sender stated, or `unknown`                                                                                                                                                                                                                                                                                                                                                                |
| `text`      | text   | no   | always  | Its message                                                                                                                                                                                                                                                                                                                                                                                                 |
| `run_id`    | text   | yes  | always  | The sender's run, when the record names one                                                                                                                                                                                                                                                                                                                                                                 |
| `link`      | text   | yes  | always  | The page it links, such as an incident's                                                                                                                                                                                                                                                                                                                                                                    |
| `sent_to`   | object | yes  | always  | What the sender says each channel did, such as `{"telegram": true, "sns": null}`                                                                                                                                                                                                                                                                                                                            |
| `fault`     | text   | yes  | always  | The condition of the fault it belongs to, or null for information. Not a column: the loader uses it to find the episode                                                                                                                                                                                                                                                                                     |

## run.json

One JSON object on one line, written by every run, also by a run that saw no fault. The loader closes an open episode last seen before `window_start` as `quiet`, unless the run still sees the fault from before the window (a check whose bad result is old). When the configured unit log is unreadable, the sorter sets the shared cutoff to the Unix epoch to defer quiet closures for all sources. Explicit clears still apply.

| Field          | Type           | Null | Present | Meaning                                           |
| -------------- | -------------- | ---- | ------- | ------------------------------------------------- |
| `run_id`       | text           | no   | always  | `alert-sorter:<run time>`                         |
| `run_at`       | time           | no   | always  | When the run read its sources                     |
| `window_start` | time           | no   | always  | The cutoff for quiet closures                     |
| `clears`       | list of clears | no   | always  | Each clear whose alert did not fire in the window |

### clears

A clear closes the stored open episode it comes after, as `cleared`, unless the run saw the fault fire again before it. A clear can be an alarm back to `OK`, a closed incident, or a check result in time, which clears `check_overdue`. A good or accepted result clears `check_failed`. A clear with no condition and no reason is a check's result in time. It ends each of the check's finding conditions that `raised` does not name. A `retired` clear closes every open episode of its component.

| Field        | Type             | Null | Present | Meaning                                                               |
| ------------ | ---------------- | ---- | ------- | --------------------------------------------------------------------- |
| `component`  | text             | no   | always  | The component whose episode it closes                                 |
| `condition`  | text             | yes  | always  | The condition it clears, or null for a check's result or a retirement |
| `cleared_at` | time             | no   | always  | When it cleared                                                       |
| `check`      | text             | no   | some    | The check whose result this is                                        |
| `raised`     | list of text     | no   | some    | The check's finding conditions still raised                           |
| `reason`     | one of `retired` | no   | some    | The component's row is retired or disabled                            |

## complete

The workflow writes it last, with the body `{}`. Its presence alone says that the folder is whole.
