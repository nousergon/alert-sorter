import { createHash } from 'node:crypto';
import { type AlertRecord, type Json, raisesAlert, text } from './log.ts';
import { type Component, type Registry, rowsOf, runtimeKey, type Wait } from './registry.ts';

/** `person`: a registry rule says a person decides. `unrouted`: no rule says who handles it. */
export type Outcome = 'incident' | 'fix-alert' | 'fix' | 'person' | 'unrouted' | 'waiting';

export interface Rules {
  /** Repositories whose fixes can be drafted automatically. */
  readonly servedRepos: readonly string[];
  /** For a unit that watches others: how to find the failed unit's name in an alert's body. */
  readonly watchers?: Readonly<Record<string, RegExp>>;
  /** The run's time, which a known wait is measured from. */
  readonly now: number;
}

/** One firing of one condition. */
export interface Firing {
  /** The component's service as registered, which may be a template. */
  readonly unit?: string;
  readonly component: string;
  /** The item it is in: its own condition, or the one it was folded into. */
  condition: string;
  /** A watcher said this component failed, so its own alert may say the same. */
  readonly watched: boolean;
  /** Its own condition, when it was folded into the component's own alert. */
  foldedFrom?: string;
  readonly instance: string;
  outcome: Outcome;
  reason: string;
  /** For `waiting`: the date its known wait runs through. For `person`: the date of a wait that has ended. */
  waitUntil?: string;
  readonly repo: string;
  readonly sourcePaths: readonly string[];
  readonly check: string;
  readonly firstAt: number;
  severity: string;
  message: string;
  lastAt: number;
  count: number;
  clearedAt: number | undefined;
  /** It came back after it was cleared. */
  flapped: boolean;
}

export const SEVERITIES = ['warning', 'error', 'critical'];

/** One record as read, with the item it went to. Without one it was information only, or a clear of nothing open. */
export interface Observed {
  readonly record: AlertRecord;
  readonly component: string;
  readonly condition: string;
  readonly severity: string;
  readonly firing?: Firing;
  /** Its component's row is retired: no fault, and its open episode closes. */
  readonly retired?: boolean;
}

/** Put every firing in one place by fixed rules. Records come oldest first. */
export function sortAlerts(records: readonly AlertRecord[], registry: Registry, rules: Rules) {
  const firings = new Map<string, Firing>();
  const observed: Observed[] = [];
  const unmatched = new Set<string>();
  let informational = 0;
  for (const record of records) {
    const { at, detail } = record;
    const subject = subjectKey(detail, registry, rules);
    const runtime = subject || runtimeKey(detail);
    const components = rowsOf(registry, runtime);
    const component = components.length === 1 ? components[0] : undefined;
    if (runtime && components.length === 0) unmatched.add(runtime);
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
    // Trust a severity only when the sender stated it.
    const severity = detail.severity_raw == null ? '' : text(detail.severity).toLowerCase();
    const seen = { record, component: name, condition: condition || 'unnamed', severity };
    // A retired row closes its episodes under every name they can be stored under: the row's id, where they opened
    // while it was in service, and the sender's own name, where they opened before it had a row. The id is left out
    // when a row in service now answers to it, so a retirement never closes a live component's episode. Every retired
    // row that answers to the name closes its own.
    if (components.length && components.every((row) => row.retired)) {
      const ids = components.map((row) => row.id).filter((id) => !rowsOf(registry, id).some((row) => !row.retired));
      // A check's exact alias may once have had its own row. A normalized match alone cannot establish that.
      const prefix = 'component_id=';
      if (record.seen?.source === 'checks' && runtime.startsWith(prefix) && registry.has(runtime)) {
        const id = runtime.slice(prefix.length);
        if (components.some((row) => row.id !== id)) ids.push(id);
      }
      for (const stored of new Set([runtime, ...ids]))
        if (stored) observed.push({ ...seen, component: stored, retired: true });
      continue;
    }
    if (detail.state === 'cleared') {
      if (firing) firing.clearedAt = at;
      observed.push({ ...seen, ...(firing && { firing }) });
      continue;
    }
    if (!raisesAlert(severity)) {
      informational++;
      observed.push(seen);
      continue;
    }
    const fault = faultOf(runtime, components.length, condition, severity);
    if (firing) {
      if (fault) Object.assign(firing, { outcome: 'fix-alert', reason: fault });
      firing.lastAt = at;
      firing.count++;
      firing.flapped ||= firing.clearedAt !== undefined;
      firing.clearedAt = undefined;
      firing.message = text(detail.body);
      if (SEVERITIES.indexOf(severity) > SEVERITIES.indexOf(firing.severity)) firing.severity = severity;
      observed.push({ ...seen, firing });
      continue;
    }
    const created: Firing = {
      component: name,
      condition: condition || 'unnamed',
      watched: subject !== '',
      instance,
      ...(fault || !component
        ? { outcome: 'fix-alert' as const, reason: fault }
        : place(component, [text(detail.alert_class), text(detail.source)], rules)),
      ...(component?.unit && { unit: component.unit }),
      repo: component?.repo ?? '',
      sourcePaths: component?.sourcePaths ?? [],
      check: component?.check ?? '',
      firstAt: at,
      severity,
      message: text(detail.body),
      lastAt: at,
      count: 1,
      clearedAt: undefined,
      flapped: false,
    };
    firings.set(key, created);
    observed.push({ ...seen, firing: created });
  }
  return { firings: fold([...firings.values()]), informational, observed, unmatched: unmatched.size };
}

/**
 * A watcher's alert about a component whose own alert is open is the same fault: it joins that item, so it
 * never makes a second issue. It stays listed there. Alone, it keeps its own item.
 */
function fold(firings: Firing[]): Firing[] {
  const placed = (f: Firing) => f.outcome !== 'fix-alert';
  for (const firing of firings) {
    if (!firing.watched || !placed(firing)) continue;
    const own = firings.find(
      (f) => f.component === firing.component && !f.watched && placed(f) && f.clearedAt === undefined,
    );
    if (own)
      Object.assign(firing, {
        foldedFrom: firing.condition,
        condition: own.condition,
        outcome: own.outcome,
        reason: `the same fault as its own open ${own.condition} alert`,
      });
  }
  return firings;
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

export function registryRule(component: Component | undefined, names: readonly string[], now: number) {
  // The closest name wins: the class, then the source, then the exception for all other alerts.
  // A wait that has ended is no longer there; one that can't be read stays, and is refused below.
  const named = [...names.filter(Boolean), ''].flatMap(
    (name) => component?.exceptions.filter((entry) => entry.name === name) ?? [],
  );
  const exception = named.filter((entry) => !(entry.wait && now >= waitEnd(entry.wait)))[0];
  const ended = named.find((entry) => entry.wait && now >= waitEnd(entry.wait))?.wait;
  const action = (!exception?.wait && exception?.action) || 'no first step given';
  return { exception, ended, action };
}

function place(
  component: Component,
  names: readonly string[],
  rules: Rules,
): { outcome: Outcome; reason: string; waitUntil?: string } {
  const { exception, ended, action } = registryRule(component, names, rules.now);
  if (exception?.wait) {
    const { until, reason } = exception.wait;
    const end = waitEnd(exception.wait);
    // A wait without an end in sight would be a mute, so it is refused and the alert goes to a person.
    if (Number.isNaN(end))
      return {
        outcome: 'person',
        reason: 'its registry row has a wait that is refused: wait_until needs a YYYY-MM-DD date and a reason',
      };
    if (end - rules.now > MAX_WAIT)
      return {
        outcome: 'person',
        reason: `its registry row has a wait that is refused: ${until} is more than 30 days after this run`,
      };
    return { outcome: 'waiting', reason: `a known wait until the end of ${until} (UTC): ${reason}`, waitUntil: until };
  }
  if (exception)
    return {
      outcome: exception.outcome,
      reason: `its registry row says: ${action}`,
    };
  // A wait that ended where no fix can be drafted must not fall back to unrouted, where nobody sees it end.
  if (ended && !rules.servedRepos.includes(component.repo))
    return {
      outcome: 'person',
      reason: `its known wait ended with ${ended.until} (${ended.reason}): move or retire the component`,
      waitUntil: ended.until,
    };
  if (!rules.servedRepos.includes(component.repo))
    return {
      outcome: 'unrouted',
      reason: `fixes are not drafted for ${component.repo || 'a row without owning_repo'}`,
    };
  const missing = [component.sourcePaths.length === 0 && 'source_paths', !component.check && 'check'].filter(Boolean);
  return missing.length
    ? { outcome: 'unrouted', reason: `the registry row lacks ${missing.join(' and ')}` }
    : { outcome: 'fix', reason: 'served repository with source_paths and check' };
}

const DAY = 86_400_000;
const MAX_WAIT = 30 * DAY;

/** When a wait ends: 00:00 UTC on the day after its date. NaN without a real date or a reason. */
function waitEnd({ until, reason }: Wait): number {
  const start = Date.parse(`${until}T00:00:00Z`);
  const real = /^\d{4}-\d{2}-\d{2}$/.test(until) && new Date(start || 0).toISOString().startsWith(until);
  return real && reason ? start + DAY : Number.NaN;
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
        ...(f.foldedFrom && { folded_from: f.foldedFrom }),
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
