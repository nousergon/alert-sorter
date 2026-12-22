# template-typescript

The starting point for a new TypeScript repository: strict types, one check command, one CI job.

## Start a repository from it

GitHub copies a template's files but none of its settings, so this command sets them. Fill in the name, description and topics in the last line. Run it again to repair the settings of a repository made this way.

```
( set -euo pipefail
setup() { N=$1 D=$2 T=$3
R="repos/nousergon/$N"
label() { gh label create "$1" -R "nousergon/$N" --color "$2" --description "$3" --force; }
gh api "$R" >/dev/null 2>&1 || gh repo create "nousergon/$N" --public --template nousergon/template-typescript
gh api --silent -X PATCH "$R" -f description="$D" -F has_wiki=false -F has_projects=false -F allow_auto_merge=true -F delete_branch_on_merge=true -F allow_squash_merge=true -F allow_merge_commit=false -F allow_rebase_merge=false
echo "{\"names\":$T}" | gh api --silent -X PUT "$R/topics" --input -
gh api --silent -X PUT "$R/vulnerability-alerts"
gh api --silent -X PUT "$R/automated-security-fixes"
label complexity:low 0E8A16 'Mechanical, with clear acceptance criteria'
label complexity:mid FBCA04 'Scoped change, some design judgment'
label complexity:high D93F0B 'Ambiguous, or spans repositories'
label needs:human-review D93F0B 'A person must review this'
gh api "$R/rulesets" --jq '.[].name' | grep -x checks >/dev/null || echo '{"name":"checks","target":"branch","enforcement":"active","conditions":{"ref_name":{"include":["~DEFAULT_BRANCH"],"exclude":[]}},"rules":[{"type":"deletion"},{"type":"non_fast_forward"},{"type":"required_status_checks","parameters":{"strict_required_status_checks_policy":false,"required_status_checks":[{"context":"check","integration_id":15368}]}}]}' | gh api --silent "$R/rulesets" --input -
I=$(gh api "$R" --jq .id)
O=orgs/nousergon/rulesets/$(gh api orgs/nousergon/rulesets --jq '.[] | select(.name == "fleet-principles").id')
C=$(gh api "$O" --jq "{conditions: (.conditions | if .repository_name then .repository_name.include |= (. + [\"$N\"] | unique) elif .repository_id then .repository_id.repository_ids |= (. + [$I] | unique) else error(\"unknown repository list\") end)}")
echo "$C" | gh api --silent -X PUT "$O" --input -
echo "$N is ready"; }
setup NAME 'What it does, in one sentence' '["typescript","TOPIC"]' )
```

Then put its name in `package.json` and run `npm install`, and replace this file, `ARCHITECTURE.md`, `src/main.ts` and its test.

| Part                                                              | Where it comes from                                       |
| ----------------------------------------------------------------- | --------------------------------------------------------- |
| Code layout, license, CI, secret scan, weekly dependency updates  | The files here                                            |
| Description, topics, labels, squash merges, branch clean-up       | The command                                               |
| Required `check` job, and the organization's principles check     | The command                                               |
| Dependency alerts and their fix pull requests                     | The command                                               |
| Security policy, contributing guide, issue forms, PR template     | [nousergon/.github](https://github.com/nousergon/.github) |
| Code scanning, secret push protection, no direct pushes to `main` | The organization's settings                               |

## Use

Needs Node 26. Node runs the TypeScript files as they are, so there is no build step.

| Command         | What it does                                             |
| --------------- | -------------------------------------------------------- |
| `npm ci`        | Install the locked packages                              |
| `npm start`     | Run the program                                          |
| `npm run check` | Format, lint, types and tests. CI runs the same command. |
| `npm run fix`   | Fix format and simple lint findings                      |

## What is not here

- Release and deployment files are added when a program needs them.
