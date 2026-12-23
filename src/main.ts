import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { readChecks } from './checks.ts';
import { INCIDENT_ROW, readIncidents } from './incidents.ts';
import { fileIssues, github, type IssueConfig } from './issues.ts';
import { isObject, type Json, RunError, readWindow } from './log.ts';
import { readRegistry } from './registry.ts';
import { sortAlerts, summarize } from './sort.ts';

const HOUR = 3600_000;

interface Config {
  log: string;
  registry: string;
  report: string;
  quiet_hours: number;
  /** The `origin` of the regular test alerts that prove the log is being written. */
  probe_origin: string;
  max_gap_hours: number;
  served_repos: string[];
  /** For each unit that watches others: the pattern whose first group is the failed unit's name in `identity_key`. */
  watchers?: Record<string, string>;
  /** Left out: only the log is read. */
  checks?: string;
  /** The incident record list. Left out: not read. */
  incidents?: string;
  /** Left out: report only. */
  issues?: IssueConfig;
}

type Kind = 'string' | 'number' | 'boolean' | 'list' | 'patterns';
const KINDS: Record<keyof Config, Kind | Record<keyof IssueConfig, Kind>> = {
  log: 'string',
  registry: 'string',
  report: 'string',
  quiet_hours: 'number',
  probe_origin: 'string',
  max_gap_hours: 'number',
  served_repos: 'list',
  watchers: 'patterns',
  checks: 'string',
  incidents: 'string',
  issues: { tracker: 'string', labels: 'list', max_new: 'number', max_files: 'number', dry_run: 'boolean' },
};
const OPTIONAL = ['watchers', 'checks', 'incidents', 'issues'];

function isPattern(value: unknown): boolean {
  try {
    return typeof value === 'string' && value !== '' && new RegExp(value) instanceof RegExp;
  } catch {
    return false;
  }
}

export function parseConfig(source: string): Config {
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    throw new RunError('the configuration is not JSON'); // the parser's message quotes the file
  }
  checkKeys(value, KINDS, 'the configuration');
  return value as unknown as Config;
}

function checkKeys(value: unknown, kinds: Record<string, Kind | Record<string, Kind>>, name: string): void {
  if (!isObject(value)) throw new RunError(`${name} is not an object`);
  for (const key of Object.keys(value))
    if (!Object.hasOwn(kinds, key)) throw new RunError(`unknown configuration key ${key}`);
  for (const [key, kind] of Object.entries(kinds)) {
    const field = value[key];
    if (field === undefined && OPTIONAL.includes(key)) continue;
    if (typeof kind === 'object') checkKeys(field, kind, `configuration key ${key}`);
    else if (!fits(field, kind)) throw new RunError(`configuration key ${key} must be a ${kind}`);
  }
}

function fits(field: unknown, kind: Kind): boolean {
  if (kind === 'list') return Array.isArray(field) && field.every((item) => typeof item === 'string');
  if (kind === 'patterns') return isObject(field) && Object.values(field).every(isPattern);
  if (kind === 'number') return typeof field === 'number' && field > 0;
  return typeof field === kind && field !== '';
}

export async function run(config: Config, now: number): Promise<Json> {
  rmSync(config.report, { force: true }); // a failed run must not leave an older report
  const quiet = config.quiet_hours * HOUR;
  const { records, unreadable } = readWindow(config.log, now - quiet, now);
  const probes = records.filter(({ detail }) => detail.origin === config.probe_origin).map(({ at }) => at);
  if (probes.length === 0) throw new RunError('the alert log holds no test alert');
  const times = [now - quiet, ...probes, now];
  if (times.some((at, i) => at - (times[i - 1] ?? at) > config.max_gap_hours * HOUR))
    throw new RunError(`the alert log has more than ${config.max_gap_hours} hours without a test alert`);
  const { registry: rows, switchedOff } = readRegistry(config.registry);
  const registry = config.incidents ? new Map([...rows, INCIDENT_ROW]) : rows;
  const checks = config.checks
    ? readChecks(config.checks, switchedOff, now)
    : { alerts: [], settled: new Set<string>() };
  const incidents = config.incidents
    ? readIncidents(config.incidents, now, config.max_gap_hours * HOUR)
    : { alerts: [], open: undefined };
  const { firings, informational } = sortAlerts([...records, ...checks.alerts, ...incidents.alerts], registry, {
    servedRepos: config.served_repos,
    now,
    watchers: Object.fromEntries(Object.entries(config.watchers ?? {}).map(([unit, p]) => [unit, new RegExp(p)])),
  });
  const runId = `alert-sorter:${new Date(now).toISOString()}`;
  const steps = config.issues
    ? await fileIssues(firings, config.issues, {
        now,
        quiet,
        settled: checks.settled,
        runId,
        call: github(),
      })
    : [];
  const conditions = summarize(firings);
  const count = (outcome: string) => conditions.filter((c) => c.outcome === outcome && c.open > 0).length;
  const summary = {
    run_id: runId,
    step: 'sort',
    outcome: steps.some(({ action }) => action === 'failed') ? 'failed' : 'ok',
    records: records.length,
    unreadable,
    checks: checks.alerts.length,
    // null: the list could not be read, which is not the same as no incident.
    ...(config.incidents && { incident_records: incidents.open ?? null }),
    informational,
    alerts: firings.length,
    open: firings.filter((f) => f.clearedAt === undefined).length,
    fix: count('fix'),
    fix_alert: count('fix-alert'),
    incident: count('incident'),
    person: count('person'),
    waiting: count('waiting'),
    dry_run: config.issues?.dry_run ?? true,
    issues: Object.fromEntries([...Map.groupBy(steps, ({ action }) => action)].map(([a, all]) => [a, all.length])),
  };
  writeFileSync(`${config.report}.new`, `${JSON.stringify({ ...summary, items: conditions, steps })}\n`);
  renameSync(`${config.report}.new`, config.report);
  return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [path, end] = process.argv.slice(2);
    // The window ends when the log was copied: a day that began later has no folder here.
    const now = Date.parse(end ?? '');
    if (!path || !(now <= Date.now())) throw new RunError('usage: alert-sorter CONFIG.json TIME_THE_LOG_WAS_COPIED');
    const summary = await run(parseConfig(readFileSync(path, 'utf8')), now);
    console.log(JSON.stringify(summary));
    if (summary.outcome !== 'ok') process.exitCode = 1;
  } catch (error) {
    // Any other error's text can quote private input, so only its kind is logged.
    const reason = error instanceof RunError ? error.message : error instanceof Error ? error.name : 'unknown';
    console.log(
      JSON.stringify({
        run_id: `alert-sorter:${new Date().toISOString()}`,
        step: 'sort',
        outcome: 'failed',
        reason,
      }),
    );
    process.exitCode = 1;
  }
}
