import { readFileSync } from 'node:fs';
import { isObject, RunError, text } from './log.ts';

const FAILURES = ['d9b373ed55a64feb8242e02dbe79a49c', '5eb03494b6584870a536b337290809b3'];

interface Entry {
  at: number;
  unit: string;
  run: string;
  message: string;
  failed: boolean;
  fromUnit: boolean;
}

export type Units = (unit: string) => string[] | undefined;

/** Failed invocations in the window and the last output of the newest one, from filter-log-events. */
export function readUnits(path: string, from = -Infinity, to = Infinity) {
  let file: unknown;
  try {
    file = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    file = isObject(error) && error.code === 'ENOENT' ? { events: [] } : undefined; // the parser's message quotes the file
  }
  if (!isObject(file) || !Array.isArray(file.events)) throw new RunError('the unit log is no readable list of events');
  const entries: Entry[] = [];
  for (const event of file.events) {
    if (!isObject(event) || typeof event.timestamp !== 'number' || !Number.isFinite(event.timestamp)) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(text(event.message));
    } catch {
      continue;
    }
    if (!isObject(entry) || !isObject(entry.body)) continue;
    const body = entry.body;
    const fromUnit = !('UNIT' in body);
    const unit = text(fromUnit ? body._SYSTEMD_UNIT : body.UNIT);
    if (!unit || typeof body.MESSAGE !== 'string') continue;
    entries.push({
      at: event.timestamp,
      unit,
      fromUnit,
      run: text('INVOCATION_ID' in body ? body.INVOCATION_ID : body._SYSTEMD_INVOCATION_ID),
      message: body.MESSAGE,
      failed: FAILURES.includes(text(body.MESSAGE_ID)),
    });
  }
  entries.sort((a, b) => a.at - b.at);
  const failed = entries.filter((e) => e.failed && e.unit.endsWith('.service') && e.at >= from && e.at <= to);
  const failures = [];
  for (const [unit, group] of Map.groupBy(failed, (e) => e.unit)) {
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
  return Object.assign(output, { failures });
}
