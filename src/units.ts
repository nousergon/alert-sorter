import { readFileSync } from 'node:fs';
import { isObject, RunError, text } from './log.ts';

export const UNIT_FAILED = 'unit_failed';
const FAILURES = ['d9b373ed55a64feb8242e02dbe79a49c', '5eb03494b6584870a536b337290809b3'];

interface Entry {
  at: number;
  unit: string;
  run: string;
  message: string;
  failed: boolean;
  fromUnit: boolean;
}

export interface Units {
  (unit: string): string[] | undefined;
  readonly available?: boolean;
}

/** Count failures in the window, but look up issue text in the whole filter-log-events export. */
export function readUnits(path: string, from = -Infinity, to = Infinity) {
  let file: unknown;
  let available = true;
  try {
    file = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    // Leave other errors to the shape check: the parser's message quotes the file.
    if (isObject(error) && error.code === 'ENOENT') {
      available = false;
      file = { events: [] };
    }
  }
  if (!isObject(file) || !Array.isArray(file.events)) throw new RunError('the unit log is no readable list of events');
  // A partial export can show a failure, but cannot prove the service went quiet.
  if (file.nextToken || file.NextToken) available = false;
  const inWindow = (at: number) => at >= from && at <= to;
  const entries: Entry[] = [];
  for (const event of file.events) {
    if (!isObject(event) || typeof event.timestamp !== 'number' || !Number.isFinite(event.timestamp)) {
      available = false;
      continue;
    }
    let entry: unknown;
    try {
      entry = JSON.parse(text(event.message));
    } catch {
      entry = undefined;
    }
    if (!isObject(entry) || !isObject(entry.body)) {
      if (inWindow(event.timestamp)) available = false;
      continue;
    }
    const body = entry.body;
    const fromUnit = !('UNIT' in body);
    const unit = text(fromUnit ? body._SYSTEMD_UNIT : body.UNIT);
    const failed = FAILURES.includes(text(body.MESSAGE_ID));
    if (!unit || typeof body.MESSAGE !== 'string') {
      if (failed && inWindow(event.timestamp)) available = false;
      continue;
    }
    entries.push({
      at: event.timestamp,
      unit,
      fromUnit,
      run: text('INVOCATION_ID' in body ? body.INVOCATION_ID : body._SYSTEMD_INVOCATION_ID),
      message: body.MESSAGE,
      failed,
    });
  }
  entries.sort((a, b) => a.at - b.at);
  const failed = entries.filter((e) => e.failed && e.unit.endsWith('.service'));
  const recent = failed.filter((e) => inWindow(e.at));
  const failures = [];
  for (const [unit, group] of Map.groupBy(recent, (e) => e.unit)) {
    const first = group[0];
    const last = group.at(-1);
    if (!first || !last) continue;
    // systemd can report both the process exit and the unit failure for one invocation.
    const count = new Set(group.map(({ run, at }) => run || at)).size;
    failures.push({ unit, first: first.at, at: last.at, count });
  }
  const output: Units = (name) => {
    const failure = failed.findLast(({ unit }) => unit === name || unit.replace(/@.+\.service$/, '@.service') === name);
    if (!failure?.run) return undefined;
    const lines = entries.filter(
      ({ at, unit, run, message }) => message && unit === failure.unit && at <= failure.at && run === failure.run,
    );
    if (!lines.some(({ fromUnit }) => fromUnit)) return undefined;
    return lines.slice(-50).map(({ message }) => message);
  };
  return Object.assign(output, { failures, available });
}
