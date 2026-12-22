import { type AlertRecord, text } from './log.ts';
import { type Component, type Registry, runtimeKey } from './registry.ts';

export type Outcome = 'incident' | 'fix-alert' | 'fix' | 'person';

export interface Rules {
  /** Repositories whose fixes can be drafted automatically. */
  readonly servedRepos: readonly string[];
  /** Components that must never repair themselves. */
  readonly incidentComponents: readonly string[];
}

/** One firing of one condition: what Alertmanager calls an alert. */
export interface Firing {
  readonly component: string;
  readonly condition: string;
  readonly instance: string;
  readonly outcome: Outcome;
  readonly reason: string;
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
    const runtime = runtimeKey(detail);
    const components = registry.get(runtime) ?? [];
    const component = components.length === 1 ? components[0] : undefined;
    const condition = text(detail.alert_class) || text(detail.source) || 'unnamed';
    const instance = text(detail.identity_key) || text(detail.dedup_key) || runtime;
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
    if (firing) {
      firing.lastAt = at;
      firing.count++;
      firing.clearedAt = undefined;
      firing.message = text(detail.body);
      if (SEVERITIES.indexOf(severity) > SEVERITIES.indexOf(firing.severity)) firing.severity = severity;
      continue;
    }
    const fault = !runtime
      ? 'the record does not say what sent it'
      : components.length === 0
        ? `no registry row for ${runtime}`
        : components.length > 1
          ? `several registry rows for ${runtime}`
          : !SEVERITIES.includes(severity)
            ? 'the sender stated no known severity'
            : '';
    firings.set(key, {
      component: name,
      condition,
      instance,
      ...(fault || !component ? { outcome: 'fix-alert' as const, reason: fault } : place(component, rules)),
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

function place(component: Component, rules: Rules): { outcome: Outcome; reason: string } {
  if (rules.incidentComponents.includes(component.id))
    return { outcome: 'incident', reason: 'this component must not repair itself' };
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
      severity: f.severity || 'unknown',
      outcome: f.outcome,
      repo: f.repo,
    },
    annotations: {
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

/** The report: one row per component and condition, which is one future issue. */
export function summarize(firings: readonly Firing[]) {
  const groups = Map.groupBy(firings, (f) => JSON.stringify([f.component, f.condition, f.outcome]));
  return [...groups.values()].map((group) => {
    const latest = group.reduce((a, b) => (b.lastAt > a.lastAt ? b : a));
    return {
      component: latest.component,
      condition: latest.condition,
      outcome: latest.outcome,
      reasons: [...new Set(group.map((f) => f.reason))],
      repo: latest.repo,
      severity: latest.severity || 'unknown',
      firing: group.filter((f) => f.clearedAt === undefined).length,
      cleared: group.filter((f) => f.clearedAt !== undefined).length,
      records: group.reduce((n, f) => n + f.count, 0),
      last_at: new Date(latest.lastAt).toISOString(),
      message: latest.message,
    };
  });
}
