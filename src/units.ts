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

/** The last output of the newest failed invocation, from filter-log-events. */
export function readUnits(path: string): Units {
  let file: unknown;
  try {
    file = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    file = undefined; // the parser's message quotes the file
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
