# AGENTS.md

`CLAUDE.md` is a symlink to this file.

## This repository is public

Never commit or write in an issue: credentials or where they are kept; account ids, resource names, hostnames or instance ids; text from a private repository; prices, vendor terms or customers; personal data. Such facts belong in the operator's private configuration, and code reads them from there. CI scans for common shapes as a backstop.

## Working here

- Use a branch and a pull request. Run `npm run check` before pushing.
- A review goes by [these 14 checks](https://github.com/nousergon/nousergon-lib/blob/main/src/nousergon_lib/review-rubric.md). Go through them before you open a pull request.
- `ARCHITECTURE.md` says what each module owns. Prefer deleting code to adding it.
- Use a dependency only when Node's own library can't do the job.
- Keep a test only if it is the one that would catch a failure, and name it for that failure.
- Log a key step once, as one JSON line with the run id. Never log a secret or an outside service's raw error text.
