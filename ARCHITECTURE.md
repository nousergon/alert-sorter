# Architecture

One row per module. A new module adds its row.

| Module             | The one thing it owns                                                                           |
| ------------------ | ----------------------------------------------------------------------------------------------- |
| `src/main.ts`      | One run: read the settings, sort, file, write the report, log one line, exit 1 on failure       |
| `src/log.ts`       | Reading alert records from the log folder                                                       |
| `src/checks.ts`    | Turning a bad or overdue check result into an alert record                                      |
| `src/incidents.ts` | Turning each incident that is not closed, or a list that can't be trusted, into an alert record |
| `src/registry.ts`  | Which component sent a record                                                                   |
| `src/sort.ts`      | The rules that give each alert one outcome, and what the report gets                            |
| `src/issues.ts`    | One GitHub issue for each component and condition whose fix can be drafted                      |

## What it leaves to others

- The caller copies the alert log, the check results, the incident list and the registry to local folders, for example with `aws s3 sync`. So this program needs no cloud library and no cloud credentials.

It keeps no state of its own: an issue's hidden comment holds which alert it is for and when that last fired.

## Why it files the issues itself

Alertmanager with [alertmanager-to-github](https://github.com/pfnet-research/alertmanager-to-github) was tried first. Both are built to run all the time, and this is a job that starts a few times a day.

- A new Alertmanager has no memory of an alert that it sent before, so it never reports that alert's end, and the issue stays open.
- alertmanager-to-github reopens an issue that a person closed as not planned, rewrites the whole issue at each notice, opens an issue for the end of an alert that never had one, and has no cap.

An API client library would replace one short function.
