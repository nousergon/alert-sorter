import { readFileSync } from 'node:fs';
import { fault } from './incidents.ts';
import { type AlertRecord, isObject, text } from './log.ts';

// SD_MESSAGE_UNIT_FAILED. Scheduling a restart alone says nothing about failure.
const FAILED = 'd9b373ed55a64feb8242e02dbe79a49c';
export const UNIT_FAILED = 'unit_failed';
export const UNREADABLE_UNIT_LOG = 'unreadable unit log';

interface Entry {
  at: number;
  unit: string;
  run: string;
  message: string;
  failed: boolean;
  fromUnit: boolean;
}

export type Units = (unit: string) => string[] | undefined;

/** Only alerts use the window. An issue can still need output from an older or later invocation. */
export function readUnits(path: string, from: number, now: number) {
  const entries: Entry[] = [];
  let readable = true;
  try {
    const source = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path));
    const file: unknown = JSON.parse(source);
    if (!isObject(file) || !Array.isArray(file.events)) readable = false;
    else {
      if (file.nextToken || file.NextToken) readable = false;
      for (const event of file.events) {
        const entry = parseEntry(event);
        if (entry) entries.push(entry);
        else readable = false;
      }
    }
  } catch {
    readable = false; // the parser's message quotes the file
  }
  entries.sort((a, b) => a.at - b.at);
  const alerts = readable
    ? failuresIn(entries, from, now)
    : [fault(path, now, UNREADABLE_UNIT_LOG, 'is no readable list of unit events')];
  return { alerts, log: output(entries), readable };
}

function failuresIn(entries: Entry[], from: number, now: number): AlertRecord[] {
  const failed = entries.filter(
    ({ failed, at, unit }) => failed && unit.endsWith('.service') && at >= from && at <= now,
  );
  const alerts: AlertRecord[] = [];
  for (const [unit, failures] of Map.groupBy(failed, (entry) => entry.unit)) {
    const first = failures[0];
    const last = failures.at(-1);
    if (!first || !last) continue;
    // A failure without an invocation id stands on its own.
    const count = new Set(failures.map((entry) => entry.run || entry)).size;
    alerts.push({
      at: last.at,
      detail: {
        runtime: { systemd_unit: unit },
        alert_class: UNIT_FAILED,
        identity_key: unit,
        severity: 'error',
        severity_raw: 'error',
        body: `Failed invocations: ${count}. First: ${new Date(first.at).toISOString()}. Newest: ${new Date(last.at).toISOString()}.`,
      },
    });
  }
  return alerts;
}

function parseEntry(event: unknown): Entry | undefined {
  if (!isObject(event) || typeof event.timestamp !== 'number') return;
  const at = event.timestamp;
  if (at < 0 || new Date(at).getTime() !== at) return;
  let entry: unknown;
  try {
    entry = JSON.parse(text(event.message));
  } catch {
    return;
  }
  if (!isObject(entry) || !isObject(entry.body)) return;
  const body = entry.body;
  const fromUnit = !('UNIT' in body);
  const unit = text(fromUnit ? body._SYSTEMD_UNIT : body.UNIT);
  const run = 'INVOCATION_ID' in body ? body.INVOCATION_ID : body._SYSTEMD_INVOCATION_ID;
  if (!unit || /[\s/]/.test(unit) || typeof body.MESSAGE !== 'string') return;
  if ('MESSAGE_ID' in body && !/^[0-9a-f]{32}$/i.test(text(body.MESSAGE_ID))) return;
  if (run !== undefined && typeof run !== 'string') return;
  return {
    at,
    unit,
    fromUnit,
    run: text(run),
    message: body.MESSAGE,
    failed: text(body.MESSAGE_ID).toLowerCase() === FAILED,
  };
}

/** The last output of the newest failed invocation, from filter-log-events. */
function output(entries: Entry[]): Units {
  return (name) => {
    const failure = entries.findLast(
      ({ failed, unit }) => failed && (unit === name || unit.replace(/@.+\.service$/, '@.service') === name),
    );
    if (!failure?.run) return undefined;
    const lines = entries.filter(
      ({ at, unit, run, message }) => message && unit === failure.unit && at <= failure.at && run === failure.run,
    );
    if (!lines.some(({ fromUnit }) => fromUnit)) return undefined;
    return lines.slice(-50).map(({ message }) => message);
  };
}
