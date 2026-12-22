import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isObject, type Json, RunError, readWindow } from './log.ts';
import { readRegistry } from './registry.ts';
import { sortAlerts, summarize, toAlertmanager } from './sort.ts';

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
  incident_components: string[];
  /** Left out: report only. */
  alertmanager_url?: string;
}

const KINDS: Record<keyof Config, 'string' | 'number' | 'list'> = {
  log: 'string',
  registry: 'string',
  report: 'string',
  quiet_hours: 'number',
  probe_origin: 'string',
  max_gap_hours: 'number',
  served_repos: 'list',
  incident_components: 'list',
  alertmanager_url: 'string',
};

export function parseConfig(source: string): Config {
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    throw new RunError('the configuration is not JSON'); // the parser's message quotes the file
  }
  if (!isObject(value)) throw new RunError('the configuration is not an object');
  for (const key of Object.keys(value))
    if (!Object.hasOwn(KINDS, key)) throw new RunError(`unknown configuration key ${key}`);
  for (const [key, kind] of Object.entries(KINDS)) {
    const field = value[key];
    if (field === undefined && key === 'alertmanager_url') continue;
    const ok =
      kind === 'list'
        ? Array.isArray(field) && field.every((item) => typeof item === 'string')
        : kind === 'number'
          ? typeof field === 'number' && field > 0
          : typeof field === 'string' && field !== '';
    if (!ok) throw new RunError(`configuration key ${key} must be a ${kind}`);
  }
  return value as unknown as Config;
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
  const registry = readRegistry(config.registry);
  const known = new Set([...registry.values()].flat().map((component) => component.id));
  for (const id of config.incident_components)
    if (!known.has(id)) throw new RunError(`incident component ${id} has no registry row an alert can match`);
  const { firings, informational } = sortAlerts(records, registry, {
    servedRepos: config.served_repos,
    incidentComponents: config.incident_components,
  });
  if (config.alertmanager_url) {
    const response = await fetch(new URL('/api/v2/alerts', config.alertmanager_url), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(toAlertmanager(firings, quiet)),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new RunError(`Alertmanager answered ${response.status}`);
  }
  const conditions = summarize(firings);
  const count = (outcome: string) => conditions.filter((c) => c.outcome === outcome && c.open > 0).length;
  const summary = {
    run_id: `alert-sorter:${new Date(now).toISOString()}`,
    step: 'sort',
    outcome: 'ok',
    sent: config.alertmanager_url !== undefined,
    records: records.length,
    unreadable,
    informational,
    alerts: firings.length,
    open: firings.filter((f) => f.clearedAt === undefined).length,
    fix: count('fix'),
    fix_alert: count('fix-alert'),
    incident: count('incident'),
    person: count('person'),
  };
  writeFileSync(`${config.report}.new`, `${JSON.stringify({ ...summary, items: conditions })}\n`);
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
