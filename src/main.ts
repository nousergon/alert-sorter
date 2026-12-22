import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isObject, type Json, readWindow } from './log.ts';
import { readRegistry } from './registry.ts';
import { sortAlerts, summarize, toAlertmanager } from './sort.ts';

const HOUR = 3600_000;

interface Config {
  log: string;
  registry: string;
  report: string;
  quiet_hours: number;
  stale_after_hours: number;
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
  stale_after_hours: 'number',
  served_repos: 'list',
  incident_components: 'list',
  alertmanager_url: 'string',
};

export function parseConfig(source: string): Config {
  const value: unknown = JSON.parse(source);
  if (!isObject(value)) throw new Error('the configuration is not an object');
  for (const key of Object.keys(value))
    if (!Object.hasOwn(KINDS, key)) throw new Error(`unknown configuration key ${key}`);
  for (const [key, kind] of Object.entries(KINDS)) {
    const field = value[key];
    if (field === undefined && key === 'alertmanager_url') continue;
    const ok =
      kind === 'list'
        ? Array.isArray(field) && field.every((item) => typeof item === 'string')
        : kind === 'number'
          ? typeof field === 'number' && field > 0
          : typeof field === 'string' && field !== '';
    if (!ok) throw new Error(`configuration key ${key} must be a ${kind}`);
  }
  return value as unknown as Config;
}

export async function run(config: Config, now = Date.now()): Promise<Json> {
  const quiet = config.quiet_hours * HOUR;
  const { records, unreadable } = readWindow(config.log, now - quiet, now);
  const newest = records.at(-1)?.at ?? 0;
  if (now - newest > config.stale_after_hours * HOUR)
    throw new Error(`the alert log has no record in the last ${config.stale_after_hours} hours`);
  const { firings, informational } = sortAlerts(records, readRegistry(config.registry), {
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
    if (!response.ok) throw new Error(`Alertmanager answered ${response.status}`);
  }
  const conditions = summarize(firings);
  const count = (outcome: string) => conditions.filter((c) => c.outcome === outcome).length;
  const summary = {
    run_id: `alert-sorter:${new Date(now).toISOString()}`,
    step: 'sort',
    outcome: unreadable ? 'unreadable_records' : 'ok',
    sent: config.alertmanager_url !== undefined,
    records: records.length,
    unreadable,
    informational,
    firings: firings.length,
    conditions: conditions.length,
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
    const [path] = process.argv.slice(2);
    if (!path) throw new Error('usage: alert-sorter CONFIG.json');
    const summary = await run(parseConfig(readFileSync(path, 'utf8')));
    console.log(JSON.stringify(summary));
    // An unreadable record may be a lost alert, so the run fails after sorting the others.
    if (summary.unreadable) process.exitCode = 1;
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown error';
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
