import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type AlertRecord, isObject, type Json, text } from './log.ts';
import type { Firing, Observed, Outcome } from './sort.ts';
import { receiptName, receiptResult } from './telegram.ts';

/** One row of `alerts.event` (nousergon_lib.alerts_catalog), without `fault_id`: the loader finds the episode. */
export interface EventRow {
  source: string;
  source_id: string;
  seen_at: string;
  component: string;
  /** The sender's own condition, also for information. */
  condition: string;
  severity: string;
  text: string;
  /** The sender's run, when the record names one. */
  run_id: string | null;
  link: string | null;
  /** Delivery outcome per channel, such as `{"telegram": true, "sns": true}`. */
  sent_to: Json | null;
  /** Not a column: the condition of the fault it belongs to, or null for information. A folded alert names its owner's. */
  fault: string | null;
}

/** What this run knows of one episode of a fault. The loader gives it its `fault_id` and counts its events. */
export interface FaultRow {
  component: string;
  condition: string;
  opened_at: string;
  last_seen_at: string;
  state: 'open' | 'closed';
  treatment: Outcome;
  /** Where its work is: the issue of a `fix`, the page of an `incident`. */
  work_link: string | null;
  wait_until: string | null;
  closed_at: string | null;
  close_reason: string | null;
}

/**
 * A clear whose alert did not fire in the window: the loader closes the stored episode it comes after. With no condition
 * it is a check's result in time, which ends each of the check's finding conditions not in `raised`.
 */
export interface ClearRow {
  component: string;
  condition: string | null;
  cleared_at: string;
  check?: string;
  raised?: string[];
  /** `retired`: the component's row is retired, so each of its open episodes closes, whatever its condition. */
  reason?: 'retired';
}

/** run.json: what the run read, whether or not it saw a fault. An open episode last seen before the window has gone quiet. */
export interface RunRow {
  run_id: string;
  run_at: string;
  window_start: string;
  clears: ClearRow[];
}

/** When one fault's alerts were put in several places, the first rule that matches wins, as in the sorter. */
const PRECEDENCE: readonly Outcome[] = ['incident', 'fix-alert', 'waiting', 'fix', 'person', 'unrouted'];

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
            // The loader finds a check's finding episodes by this shape: `<condition>:<check>:<condition>@` (nousergon_lib.alerts_catalog).
            id: `${text(record.detail.alert_class) || text(record.detail.source)}:${text(record.detail.identity_key)}@${iso(record.at)}`,
          },
        },
  );

function telegramOutcome(path: string, key: string): boolean | null {
  try {
    const result = receiptResult(key, readFileSync(path, 'utf8'));
    return result === 'unknown' ? null : result === 'accepted';
  } catch {
    return null;
  }
}

/** Every record read, once each. */
export function eventRows(observed: readonly Observed[], receipts?: string): EventRow[] {
  const names = receipts && new Set(readdirSync(receipts));
  const rows = new Map<string, EventRow>();
  for (const { record, component, condition, severity, firing } of observed) {
    const { seen, detail } = record;
    if (!seen) continue;
    const key = JSON.stringify([seen.source, seen.id]);
    if (rows.has(key)) continue;
    let sent_to = isObject(detail.channels) ? detail.channels : null;
    if (receipts && names) {
      const name = receiptName(key);
      if (names.has(name)) sent_to = { ...sent_to, telegram: telegramOutcome(join(receipts, name), key) };
    }
    rows.set(key, {
      source: seen.source,
      source_id: seen.id,
      seen_at: iso(seen.at ?? record.at),
      component: firing?.component ?? component,
      condition,
      severity: severity || 'unknown',
      text: text(detail.body),
      run_id: text(detail.run_id) || null,
      link: seen.link ?? null,
      sent_to,
      fault: firing?.condition ?? null,
    });
  }
  return [...rows.values()];
}

/**
 * One row per episode of each component and condition in the window. An episode opens with a record while none of the
 * fault's alerts is open, and closes when its last open alert is cleared, so an alarm that clears and fires again is
 * two. A fault goes where its treatment says: an issue, the incident's own page, or a wait with a date; `person` and
 * `fix-alert` have no destination yet. `links` holds the open issue of each fault that has one.
 */
export function faultRows(observed: readonly Observed[], links: ReadonlyMap<string, string>): FaultRow[] {
  const rows: FaultRow[] = [];
  for (const [key, records] of Map.groupBy(
    observed.filter((o) => o.firing),
    (o) => faultKey(o.firing as Firing),
  )) {
    const episodes: {
      opened: number;
      last: number;
      closed?: number;
      firings: Set<Firing>;
      link?: string | undefined;
    }[] = [];
    const open = new Set<string>();
    let current: (typeof episodes)[number] | undefined;
    // Records come oldest first, as the sorter read them.
    for (const { record, firing } of records) {
      const { instance } = firing as Firing;
      if (record.detail.state === 'cleared') {
        if (current && open.delete(instance) && open.size === 0) {
          current.closed = record.at;
          current = undefined;
        }
        continue;
      }
      // It opens with its oldest record: an alarm still firing was seen at its change, before the window.
      const seenAt = record.seen?.at ?? record.at;
      if (!current) {
        current = { opened: seenAt, last: record.at, firings: new Set() };
        episodes.push(current);
      }
      open.add(instance);
      current.opened = Math.min(current.opened, seenAt);
      current.last = Math.max(current.last, record.at);
      current.firings.add(firing as Firing);
      current.link ??= record.seen?.link;
    }
    for (const episode of episodes) {
      const [first] = episode.firings;
      if (!first) continue;
      const firings = [...episode.firings];
      const treatment = PRECEDENCE.find((o) => firings.some((f) => f.outcome === o)) ?? 'person';
      const waits = firings.flatMap((f) => (f.outcome === 'waiting' && f.waitUntil ? [f.waitUntil] : []));
      const workLink = treatment === 'fix' ? links.get(key) : treatment === 'incident' ? episode.link : undefined;
      rows.push({
        component: first.component,
        condition: first.condition,
        opened_at: iso(episode.opened),
        last_seen_at: iso(episode.last),
        state: episode.closed === undefined ? 'open' : 'closed',
        treatment,
        work_link: workLink ?? null,
        wait_until: treatment === 'waiting' ? (waits.sort().at(-1) ?? null) : null,
        closed_at: episode.closed === undefined ? null : iso(episode.closed),
        close_reason: episode.closed === undefined ? null : 'cleared',
      });
    }
  }
  return rows;
}

/**
 * Every clear of an alert that did not fire in the window, once per fault and time: an alarm that fired before the
 * window, a check whose result is good again, an incident now closed. Without it the stored episode stays open until quiet.
 */
export function clearRows(observed: readonly Observed[]): ClearRow[] {
  const rows = new Map<string, ClearRow>();
  for (const { record, component, condition, firing, retired } of observed) {
    if (retired && !Number.isNaN(record.at)) {
      const row: ClearRow = { component, condition: null, cleared_at: iso(record.at), reason: 'retired' };
      rows.set(JSON.stringify([component, 'retired']), row);
      continue;
    }
    if (firing || record.detail.state !== 'cleared' || Number.isNaN(record.at)) continue;
    const { raised } = record.detail;
    const row: ClearRow = Array.isArray(raised)
      ? {
          component,
          condition: null,
          cleared_at: iso(record.at),
          check: text(record.detail.identity_key),
          raised: raised.map(text),
        }
      : { component, condition, cleared_at: iso(record.at) };
    rows.set(JSON.stringify(row), row);
  }
  return [...rows.values()];
}

/** Open faults whose treatment has no live destination: no issue, no incident page, and no wait. */
export const undelivered = (faults: readonly FaultRow[]): number =>
  faults.filter((f) => f.state === 'open' && f.treatment !== 'waiting' && !f.work_link).length;

/** Each file is written whole, so a reader never sees half of one. */
export function writeCatalog(
  folder: string,
  run: RunRow,
  events: readonly EventRow[],
  faults: readonly FaultRow[],
): void {
  mkdirSync(folder, { recursive: true });
  for (const [name, rows] of [
    ['faults.ndjson', faults],
    ['events.ndjson', events],
    ['run.json', [run]],
  ] as const) {
    const path = join(folder, name);
    writeFileSync(`${path}.new`, rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
    renameSync(`${path}.new`, path);
  }
}
