# Architecture

One row per module. A new module adds its row.

| Module            | The one thing it owns                                                                     |
| ----------------- | ----------------------------------------------------------------------------------------- |
| `src/main.ts`     | One run: read the settings, sort, send, write the report, log one line, exit 1 on failure |
| `src/log.ts`      | Reading alert records from the log folder                                                 |
| `src/checks.ts`   | Turning a bad or overdue check result into an alert record                                |
| `src/registry.ts` | Which component sent a record                                                             |
| `src/sort.ts`     | The rules that give each alert one outcome, and what Alertmanager and the report get      |

## What it leaves to others

- Alertmanager groups alerts, waits, and stays quiet until a set date. A dated silence there is the "wait" outcome, so this program has no code for it.
- [alertmanager-to-github](https://github.com/pfnet-research/alertmanager-to-github) opens, updates, closes and reopens the issues.
- The caller copies the alert log, the check results and the registry to local folders, for example with `aws s3 sync`. So this program needs no cloud library and no credentials.

It keeps no state. Alertmanager loses its alerts when it restarts, so every run sends the whole window again.
