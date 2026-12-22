# Architecture

One row per module. A new module adds its row.

| Module        | The one thing it owns                                                                    |
| ------------- | ---------------------------------------------------------------------------------------- |
| `src/main.ts` | Start the program, log one JSON line per key step with the run id, and exit 1 on failure |
