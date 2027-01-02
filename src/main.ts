import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { ALARM_WITHOUT_ROW, readAlarmSnapshot } from './alarms.ts';
import { clearRows, eventRows, faultRows, tagged, undelivered, writeCatalog } from './catalog.ts';
import { readChecks } from './checks.ts';
import { readCrucible } from './crucible.ts';
import { INCIDENT_ROW, readIncidents } from './incidents.ts';
import { fileIssues, github, type IssueConfig } from './issues.ts';
import { type AlertRecord, isObject, type Json, RunError, readWindow } from './log.ts';
import { type Registry, type RowAddition, readRegistry, rowsOf, runtimeKey, unreached } from './registry.ts';
import { type Rules, sortAlerts, summarize } from './sort.ts';
import { readUnits } from './units.ts';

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
  /** Additions by component_id, for rows in repositories that are frozen until they are archived. */
  rows?: Record<string, RowAddition>;
  /** For each unit that watches others: the pattern whose first group is the failed unit's name in `identity_key`. */
  watchers?: Record<string, string>;
  /** Left out: only the log is read. */
  checks?: string;
  /** The incident record list. Left out: not read. */
  incidents?: string;
  /** The cloud alarms and their history for the window, in one JSON file. Left out: not read. */
  alarms?: string;
  /** Journal events for service failures and issue text, from one filter-log-events export. */
  units?: string;
  units_alarm?: string;
  /** A folder of Crucible's alert records. Left out: not read. */
  crucible?: string;
  /** The folder that gets the catalog rows, events.ndjson and faults.ndjson. Left out: none are written. */
  catalog?: string;
  /** A local copy of the handler's Telegram receipts. */
  receipts?: string;
  /** Left out: report only. */
  issues?: IssueConfig;
}

type Kind = 'string' | 'number' | 'boolean' | 'list' | 'patterns' | 'additions';
const KINDS: Record<keyof Config, Kind | Record<keyof IssueConfig, Kind>> = {
  log: 'string',
  registry: 'string',
  report: 'string',
  quiet_hours: 'number',
  probe_origin: 'string',
  max_gap_hours: 'number',
  served_repos: 'list',
  rows: 'additions',
  watchers: 'patterns',
  checks: 'string',
  incidents: 'string',
  alarms: 'string',
  units: 'string',
  units_alarm: 'string',
  crucible: 'string',
  catalog: 'string',
  receipts: 'string',
  issues: {
    tracker: 'string',
    labels: 'list',
    person_labels: 'list',
    max_new: 'number',
    max_files: 'number',
    dry_run: 'boolean',
  },
};
const OPTIONAL = [
  'rows',
  'watchers',
  'checks',
  'incidents',
  'alarms',
  'crucible',
  'catalog',
  'receipts',
  'issues',
  'units',
  'units_alarm',
  'person_labels',
];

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
  const config = value as unknown as Config;
  for (const row of Object.values(config.rows ?? {}))
    if (row.alerts?.some((alert) => Object.hasOwn(alert, 'send')))
      throw new RunError('send belongs in the registry file because only that file is published');
  if (config.units_alarm && !config.units) throw new RunError('configuration key units_alarm requires units');
  return config;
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
  if (kind === 'additions')
    return (
      isObject(field) &&
      Object.values(field).every(
        (added) =>
          isObject(added) &&
          Object.keys(added).every((key) => key === 'alerts' || key === 'alias_ids') &&
          (added.alerts === undefined || (Array.isArray(added.alerts) && added.alerts.every(isObject))) &&
          (added.alias_ids === undefined ||
            (Array.isArray(added.alias_ids) &&
              added.alias_ids.every((name) => typeof name === 'string' && name !== ''))),
      )
    );
  if (kind === 'patterns') return isObject(field) && Object.values(field).every(isPattern);
  if (kind === 'number') return typeof field === 'number' && field > 0;
  return typeof field === kind && field !== '';
}

export function sortingRules(config: Config, now: number): Rules {
  return {
    servedRepos: config.served_repos,
    now,
    watchers: Object.fromEntries(Object.entries(config.watchers ?? {}).map(([unit, p]) => [unit, new RegExp(p)])),
  };
}

function alarmOwnership(names: string[], now: number) {
  const detail = {
    runtime: { component_id: 'alert-sorter' },
    alert_class: ALARM_WITHOUT_ROW,
    identity_key: ALARM_WITHOUT_ROW,
  };
  if (!names.length) return [{ at: now, detail: { ...detail, state: 'cleared' } }];
  return tagged('checks', [
    { at: now, detail: { ...detail, severity: 'warning', severity_raw: 'warning', body: names.join('\n') } },
  ]);
}

/** A service that fails this often within the window needs more than one good run to count as repaired. */
const REPEATED = 3;

/**
 * A clear for each failed service whose own check has a good result from after the failure: a later run worked.
 * After repeated failures, that result must also come later than the failures lasted.
 */
function recovered(failures: readonly AlertRecord[], good: ReadonlyMap<string, number>, registry: Registry) {
  return failures.flatMap(({ at, detail }) => {
    const rows = rowsOf(registry, runtimeKey(detail));
    const worked = rows.length === 1 && rows[0] ? good.get(rows[0].id) : undefined;
    if (worked === undefined || worked <= at) return [];
    // Without a first failure the comparison is false, so the fault stays open.
    if (Number(detail.failures) >= REPEATED && !(worked - at > at - Number(detail.first_failed_at))) return [];
    return [{ at: worked, detail: { ...detail, state: 'cleared' } }];
  });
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
  const { registry: rows, unused } = readRegistry(config.registry, config.rows);
  const registry = config.incidents ? new Map([...rows, INCIDENT_ROW]) : rows;
  const checks = config.checks
    ? readChecks(config.checks, now)
    : { alerts: [], settled: new Set<string>(), clears: [], good: new Map<string, number>() };
  const incidents = config.incidents
    ? readIncidents(config.incidents, now, config.max_gap_hours * HOUR)
    : { alerts: [], open: undefined, clears: [] };
  const alarms = config.alarms ? readAlarmSnapshot(config.alarms, now - quiet, now) : undefined;
  const withoutRow = alarms?.names
    .filter((name) => !name.trim() || rowsOf(registry, `cloudwatch_alarm=${name}`).length !== 1)
    .map((name) => (name.trim() ? name : 'unnamed'))
    .sort();
  const crucible = config.crucible ? readCrucible(config.crucible, now - quiet, now) : [];
  const units = config.units ? readUnits(config.units, now - quiet, now) : undefined;
  const name = config.units_alarm;
  let alarmRecords = alarms?.records ?? [];
  if (units?.readable && name && alarms?.names.includes(name)) {
    alarmRecords = alarmRecords.map((record) =>
      record.detail.alert_class === name
        ? { ...record, detail: { ...record.detail, severity: 'info', state: null } }
        : record,
    );
    // End an earlier episode even when the alarm has no change in the window.
    const runtime = { cloudwatch_alarm: name };
    alarmRecords.push({ at: now, detail: { runtime, alert_class: name, identity_key: name, state: 'cleared' } });
  }
  const read = [
    ...tagged('alert log', records),
    ...tagged('checks', checks.alerts),
    ...tagged('incidents', incidents.alerts),
    ...alarmRecords,
    ...(withoutRow ? alarmOwnership(withoutRow, now) : []),
    ...crucible,
    // A clear has no event of its own: it only ends the episode it comes after.
    ...checks.clears,
    ...(incidents.clears ?? []),
  ].sort((a, b) => a.at - b.at);
  const rules = sortingRules(config, now);
  let sorted = sortAlerts(read, registry, rules);
  if (units?.alerts.length) {
    // Only faults still open after all clears can stand in for a unit failure.
    const open = new Set(sorted.firings.filter((f) => f.clearedAt === undefined).map((f) => f.component));
    const extra = units.alerts.filter(({ detail }) => {
      const key = runtimeKey(detail);
      if (!key) return true; // an unreadable log always needs its own alert
      const matches = rowsOf(registry, key);
      return !open.has(matches.length === 1 && matches[0] ? matches[0].id : key);
    });
    if (extra.length) {
      read.push(...tagged('units', extra), ...recovered(extra, checks.good, registry));
      read.sort((a, b) => a.at - b.at);
      sorted = sortAlerts(read, registry, rules);
    }
  }
  const { firings, informational, observed, unmatched } = sorted;
  const runId = `alert-sorter:${new Date(now).toISOString()}`;
  const events = eventRows(observed, config.receipts);
  const { steps, live } = config.issues
    ? await fileIssues(firings, config.issues, {
        now,
        quiet,
        settled: checks.settled,
        runId,
        call: github(),
        ...(units && { units: units.log }),
      })
    : { steps: [], live: new Map<string, string>() };
  const faults = faultRows(observed, live);
  // A failed write fails the run: a catalog that silently stops looks like a quiet fleet.
  const window = {
    run_id: runId,
    run_at: new Date(now).toISOString(),
    // The loader has one quiet cutoff for all sources. Defer quiet closes until the copy is complete.
    window_start: new Date(units?.readable === false ? 0 : now - quiet).toISOString(),
    clears: clearRows(observed),
  };
  if (config.catalog) writeCatalog(config.catalog, window, events, faults);
  const conditions = summarize(firings);
  const count = (outcome: string) => conditions.filter((c) => c.outcome === outcome && c.open > 0).length;
  const summary = {
    run_id: runId,
    step: 'sort',
    outcome: steps.some(({ action }) => action === 'failed' || action === 'refused') ? 'failed' : 'ok',
    records: records.length,
    unreadable,
    checks: checks.alerts.length,
    ...(alarms && { alarm_records: alarms.records.length, alarms_without_row: withoutRow?.length }),
    ...(config.crucible && { crucible_records: crucible.length }),
    // null: the list could not be read, which is not the same as no incident.
    ...(config.incidents && { incident_records: incidents.open ?? null }),
    informational,
    alerts: firings.length,
    open: firings.filter((f) => f.clearedAt === undefined).length,
    fix: count('fix'),
    fix_alert: count('fix-alert'),
    incident: count('incident'),
    person: count('person'),
    unrouted: count('unrouted'),
    // Senders that no registry row matched, by their own name.
    unmatched,
    unused_config_rows: unused,
    // A person's alert that the send gate keeps from everyone: it must be sent, or be filed as a fix.
    unreached: unreached(rows),
    // Open alerts whose known wait ended where no fix can be filed: nothing else tells anyone, so the caller fails on it.
    ended_waits: [
      ...new Set(
        firings
          .filter((f) => f.outcome === 'person' && f.waitUntil && f.clearedAt === undefined)
          .map((f) => `${f.component}/${f.condition}`),
      ),
    ].sort(),
    waiting: count('waiting'),
    events: events.length,
    faults: faults.length,
    undelivered: undelivered(faults),
    ...(units && { log_missing: steps.filter((step) => step.log === 'missing').length }),
    dry_run: config.issues?.dry_run ?? true,
    issues: Object.fromEntries([...Map.groupBy(steps, ({ action }) => action)].map(([a, all]) => [a, all.length])),
  };
  const report = { ...summary, alarms_without_row: withoutRow, items: conditions, steps };
  writeFileSync(`${config.report}.new`, `${JSON.stringify(report)}\n`);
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
