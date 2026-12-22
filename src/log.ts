import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';

export type Json = Record<string, unknown>;

export interface AlertRecord {
  readonly at: number;
  readonly detail: Json;
}

export const text = (value: unknown): string => (typeof value === 'string' ? value : '');

export const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A failure this program explains itself, so its text is safe to log. */
export class RunError extends Error {}

/**
 * Split JSON objects written one after another, with or without newlines between them.
 * Text that belongs to no whole object is returned too: it fails to parse, so it is counted.
 */
export function splitObjects(source: string): string[] {
  const found: string[] = [];
  let start = 0;
  let depth = 0;
  let quoted = false;
  const take = (end: number) => {
    const piece = source.slice(start, end).trim();
    if (piece) found.push(piece);
    start = end;
  };
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (quoted) {
      if (c === '\\') i++;
      else if (c === '"') quoted = false;
    } else if (c === '{') {
      if (depth++ === 0) take(i);
    } else if (depth > 0) {
      if (c === '"') quoted = true;
      else if (c === '}' && --depth === 0) take(i + 1);
    }
  }
  take(source.length);
  return found;
}

/**
 * Read the records of the window from a log kept in `dt=YYYY-MM-DD` folders.
 * One that can't be read may be a lost alert, so it becomes an alert that names its file.
 */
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
        if (!record) {
          unreadable++;
          records.push({ at: Math.min(d + day - 1, to), detail: lostRecord(`${basename(partition)}/${name}`) });
        } else if (record.at >= from && record.at <= to) records.push(record);
      }
    }
  }
  records.sort((a, b) => a.at - b.at);
  return { records, unreadable };
}

const lostRecord = (file: string): Json => ({
  source: 'unreadable record',
  identity_key: file,
  severity: 'error',
  severity_raw: 'error',
  body: `${file} holds a record that can't be read`,
});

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
