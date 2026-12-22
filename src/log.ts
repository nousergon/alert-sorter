import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export type Json = Record<string, unknown>;

export interface AlertRecord {
  readonly at: number;
  readonly detail: Json;
}

export const text = (value: unknown): string => (typeof value === 'string' ? value : '');

export const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Split JSON objects written one after another, with or without newlines between them. */
export function splitObjects(source: string): string[] {
  const found: string[] = [];
  let start = -1;
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (quoted) {
      if (c === '\\') i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === '{' && depth++ === 0) start = i;
    else if (c === '}' && depth > 0 && --depth === 0) {
      found.push(source.slice(start, i + 1));
      start = -1;
    }
  }
  if (start >= 0) found.push(source.slice(start)); // cut short: fails to parse, so it is counted
  return found;
}

/** Read the records of the window from a log kept in `dt=YYYY-MM-DD` folders. */
export function readWindow(folder: string, from: number, to: number) {
  const records: AlertRecord[] = [];
  let unreadable = 0;
  const day = 24 * 3600_000;
  for (let d = Math.floor(from / day) * day; d <= to; d += day) {
    const partition = join(folder, `dt=${new Date(d).toISOString().slice(0, 10)}`);
    if (!existsSync(partition)) continue;
    for (const name of readdirSync(partition).sort()) {
      for (const source of splitObjects(readFileSync(join(partition, name), 'utf8'))) {
        const record = parseRecord(source);
        if (!record) unreadable++;
        else if (record.at >= from && record.at <= to) records.push(record);
      }
    }
  }
  records.sort((a, b) => a.at - b.at);
  return { records, unreadable };
}

function parseRecord(source: string): AlertRecord | undefined {
  try {
    const value: unknown = JSON.parse(source);
    if (!isObject(value) || !isObject(value.detail)) return undefined;
    const at = Date.parse(text(value.time));
    return Number.isNaN(at) ? undefined : { at, detail: value.detail };
  } catch {
    return undefined;
  }
}
