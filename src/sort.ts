import { createHash } from 'node:crypto';
import { type AlertRecord, type Json, text } from './log.ts';
import { type Component, type Registry, rowsOf, runtimeKey } from './registry.ts';

export type Outcome = 'incident' | 'fix-alert' | 'fix' | 'person';

export interface Rules {
  /** Repositories whose fixes can be drafted automatically. */
  readonly servedRepos: readonly string[];
  /** For a unit that watches others: how to find the failed unit's name in an alert's body. */
  readonly watchers?: Readonly<Record<string, RegExp>>;
}

/** One firing of one condition: what Alertmanager calls an alert. */
export interface Firing {
  readonly component: string;
  readonly condition: string;
  readonly instance: string;
  outcome: Outcome;
  reason: string;
  readonly repo: string;
  readonly sourcePaths: readonly string[];
  readonly check: string;
  readonly firstAt: number;
  severity: string;
  message: string;
  lastAt: number;
  count: number;
  clearedAt: number | undefined;
}

const SEVERITIES = ['warning', 'error', 'critical'];

/** Put every firing in one place by fixed rules. Records come oldest first. */
export function sortAlerts(records: readonly AlertRecord[], registry: Registry, rules: Rules) {
  const firings = new Map<string, Firing>();
  let informational = 0;
  for (const { at, detail } of records) {
    const runtime = subjectKey(detail, registry, rules) || runtimeKey(detail);
    const components = rowsOf(registry, runtime);
    const component = components.length === 1 ? components[0] : undefined;
    const condition = text(detail.alert_class) || text(detail.source);
    // Without an identity, only the same message from the same unit is the same alert.
    const instance =
      text(detail.identity_key) ||
      text(detail.dedup_key) ||
      `message:${createHash('sha256')
        .update(runtime + text(detail.body))
        .digest('hex')
        .slice(0, 16)}`;
    const name = component?.id ?? (runtime || 'unknown sender');
    const key = JSON.stringify([name, condition, instance]);
    const firing = firings.get(key);
    if (detail.state === 'cleared') {
      if (firing) firing.clearedAt = at;
      continue;
    }
    // Trust a severity only when the sender stated it.
    const severity = detail.severity_raw == null ? '' : text(detail.severity).toLowerCase();
    if (severity === 'info') {
      informational++;
      continue;
    }
    const fault = faultOf(runtime, components.length, condition, severity);
    if (firing) {
      if (fault) Object.assign(firing, { outcome: 'fix-alert', reason: fault });
      firing.lastAt = at;
      firing.count++;
      firing.clearedAt = undefined;
      firing.message = text(detail.body);
      if (SEVERITIES.indexOf(severity) > SEVERITIES.indexOf(firing.severity)) firing.severity = severity;
      continue;
    }
    firings.set(key, {
      component: name,
      condition: condition || 'unnamed',
      instance,
      ...(fault || !component
        ? { outcome: 'fix-alert' as const, reason: fault }
        : place(component, [text(detail.alert_class), text(detail.source)], rules)),
      repo: component?.repo ?? '',
      sourcePaths: component?.sourcePaths ?? [],
      check: component?.check ?? '',
      firstAt: at,
      severity,
      message: text(detail.body),
      lastAt: at,
      count: 1,
      clearedAt: undefined,
    });
  }
  return { firings: [...firings.values()], informational };
}

/** The unit that a watcher's alert is about, as a registry key, or "" when it has no row of its own. */
function subjectKey(detail: Json, registry: Registry, rules: Rules): string {
  const pattern = rules.watchers?.[runtimeKey(detail).replace(/^.*?=/, '')];
  // Not from the identity: senders may cut it short, and half a name can't be told from no name.
  const unit = pattern?.exec(text(detail.body))?.[1];
  const key = `systemd_unit=${unit?.replace(/\.timer$/, '.service')}`;
  return rowsOf(registry, key).length === 1 ? key : '';
}

/** What is wrong with the alert itself, or ''. */
function faultOf(runtime: string, rows: number, condition: string, severity: string): string {
  if (!runtime) return 'the record does not say what sent it';
  if (rows === 0) return `no registry row for ${runtime}`;
  if (rows > 1) return `several registry rows for ${runtime}`;
  if (!condition) return 'the record names no condition';
  return SEVERITIES.includes(severity) ? '' : 'the sender stated no known severity';
}

function place(component: Component, names: readonly string[], rules: Rules): { outcome: Outcome; reason: string } {
  // The closest name wins: the class, then the source, then the exception for all other alerts.
  const exception = [...names.filter(Boolean), ''].flatMap((name) =>
    component.exceptions.filter((entry) => entry.name === name),
  )[0];
  if (exception)
    return {
      outcome: exception.outcome,
      reason: `its registry row says: ${exception.action || 'no first step given'}`,
    };
  if (!rules.servedRepos.includes(component.repo))
    return {
      outcome: 'person',
      reason: `fixes are not drafted for ${component.repo || 'a row without owning_repo'}`,
    };
  const missing = [component.sourcePaths.length === 0 && 'source_paths', !component.check && 'check'].filter(Boolean);
  return missing.length
    ? { outcome: 'person', reason: `the registry row lacks ${missing.join(' and ')}` }
    : { outcome: 'fix', reason: 'served repository with source_paths and check' };
}

/** Alertmanager holds no alerts across a restart, so every run sends the whole window again. */
export function toAlertmanager(firings: readonly Firing[], quietMs: number) {
  const iso = (at: number) => new Date(at).toISOString();
  return firings.map((f) => ({
    labels: {
      alertname: f.condition,
      component: f.component,
      instance: f.instance,
      outcome: f.outcome,
      repo: f.repo,
    },
    annotations: {
      severity: f.severity || 'unknown', // as a label, a rise would make a second alert
      summary: f.message.split('\n')[0] ?? '',
      message: f.message,
      reason: f.reason,
      source_paths: f.sourcePaths.join('\n'),
      check: f.check,
    },
    startsAt: iso(f.firstAt),
    endsAt: iso(f.clearedAt ?? f.lastAt + quietMs),
  }));
}

/** The report: one row per component, condition and outcome, with every alert in it. */
export function summarize(firings: readonly Firing[]) {
  const groups = Map.groupBy(firings, (f) => JSON.stringify([f.component, f.condition, f.outcome]));
  return [...groups.values()].flatMap((group) => {
    const [first] = group;
    if (!first) return [];
    const { component, condition, outcome, repo } = first;
    return {
      component,
      condition,
      outcome,
      repo,
      open: group.filter((f) => f.clearedAt === undefined).length,
      alerts: group.map((f) => ({
        instance: f.instance,
        open: f.clearedAt === undefined,
        reason: f.reason,
        severity: f.severity || 'unknown',
        records: f.count,
        first_at: new Date(f.firstAt).toISOString(),
        last_at: new Date(f.lastAt).toISOString(),
        message: f.message,
      })),
    };
  });
}
