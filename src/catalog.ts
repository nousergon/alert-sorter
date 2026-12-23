import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type AlertRecord, isObject, type Json, text } from './log.ts';
import type { Firing, Observed, Outcome } from './sort.ts';

/** One row of `alerts.event` (sql/catalog.sql). */
export interface EventRow {
  source: string;
  source_id: string;
  seen_at: string;
  component: string;
  /** With `component`, the fault it belongs to; null for information only, or a clear of nothing open. */
  condition: string | null;
  state: string | null;
  severity: string;
  text: string;
  link: string | null;
  /** The sender's delivery outcome per channel, as it gave it, such as `{"telegram": true, "sns": true}`. */
  channels: Json | null;
}

/** One row of `alerts.fault`, as this run sees it. The loader counts the events itself. */
export interface FaultRow {
  component: string;
  condition: string;
  first_seen: string;
  last_seen: string;
  state: 'open' | 'closed';
  outcome: Outcome;
  sent_to: string | null;
  wait_until: string | null;
  closed_at: string | null;
  close_reason: string | null;
  /** Not a column: the start of the run's window. An open fault last seen before it has gone quiet. */
  window_start: string;
}

/** When one fault's alerts were put in several places, the first rule that matches wins, as in the sorter. */
const PRECEDENCE: readonly Outcome[] = ['incident', 'fix-alert', 'waiting', 'fix', 'person'];

const iso = (at: number) => new Date(at).toISOString();
export const faultKey = ({ component, condition }: { component: string; condition: string }) =>
  JSON.stringify([component, condition]);

/** Give a source's records the catalog key that a reader didn't: its condition, its identity and its time. */
export const tagged = (source: string, records: readonly AlertRecord[]): AlertRecord[] =>
  records.map((record) =>
    record.seen
      ? record
      : {
          ...record,
          seen: {
            source,
            id: `${text(record.detail.alert_class) || text(record.detail.source)}:${text(record.detail.identity_key)}@${iso(record.at)}`,
          },
        },
  );

/** Every record read, once each. */
export function eventRows(observed: readonly Observed[]): EventRow[] {
  const rows = new Map<string, EventRow>();
  for (const { record, component, severity, firing } of observed) {
    const { seen, detail } = record;
    if (!seen) continue;
    const key = JSON.stringify([seen.source, seen.id]);
    if (rows.has(key)) continue;
    rows.set(key, {
      source: seen.source,
      source_id: seen.id,
      seen_at: iso(seen.at ?? record.at),
      component: firing?.component ?? component,
      condition: firing?.condition ?? null,
      state: text(detail.state) || null,
      severity: severity || 'unknown',
      text: text(detail.body),
      link: seen.link ?? null,
      channels: isObject(detail.channels) ? detail.channels : null,
    });
  }
  return [...rows.values()];
}

/**
 * One row per component and condition. `links` holds the open issue of each fault that has one. A fault goes
 * where its outcome says: an issue, the incident's own page, or a wait with a date; `person` and `fix-alert`
 * have no destination yet.
 */
export function faultRows(
  firings: readonly Firing[],
  observed: readonly Observed[],
  links: ReadonlyMap<string, string>,
  windowStart: number,
): FaultRow[] {
  const incidentLinks = new Map<string, string>();
  for (const { record, firing } of observed)
    if (firing && record.seen?.link) incidentLinks.set(faultKey(firing), record.seen.link);
  return [...Map.groupBy(firings, faultKey)].flatMap(([key, group]) => {
    const [first] = group;
    if (!first) return [];
    const open = group.filter((f) => f.clearedAt === undefined);
    const deciding = open.length ? open : group;
    const outcome = PRECEDENCE.find((o) => deciding.some((f) => f.outcome === o)) ?? 'person';
    const waits = deciding.flatMap((f) => (f.outcome === 'waiting' && f.waitUntil ? [f.waitUntil] : []));
    const sentTo = outcome === 'fix' ? links.get(key) : outcome === 'incident' ? incidentLinks.get(key) : undefined;
    const closedAt = open.length ? undefined : Math.max(...group.map((f) => f.clearedAt ?? 0));
    return {
      component: first.component,
      condition: first.condition,
      first_seen: iso(Math.min(...group.map((f) => f.firstAt))),
      last_seen: iso(Math.max(...group.map((f) => f.lastAt))),
      state: open.length ? 'open' : 'closed',
      outcome,
      sent_to: sentTo ?? null,
      wait_until: outcome === 'waiting' ? (waits.sort().at(-1) ?? null) : null,
      closed_at: closedAt === undefined ? null : iso(closedAt),
      close_reason: closedAt === undefined ? null : 'cleared',
      window_start: iso(windowStart),
    };
  });
}

/** Open faults whose outcome has no live destination: no issue, no incident page, and no wait. */
export const undelivered = (faults: readonly FaultRow[]): number =>
  faults.filter((f) => f.state === 'open' && f.outcome !== 'waiting' && !f.sent_to).length;

/** Each file is written whole, so a reader never sees half of one. */
export function writeCatalog(folder: string, events: readonly EventRow[], faults: readonly FaultRow[]): void {
  mkdirSync(folder, { recursive: true });
  for (const [name, rows] of [
    ['faults.ndjson', faults],
    ['events.ndjson', events],
  ] as const) {
    const path = join(folder, name);
    writeFileSync(`${path}.new`, rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
    renameSync(`${path}.new`, path);
  }
}
