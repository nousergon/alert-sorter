import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { topicMessage } from './topics.ts';

export type Json = Record<string, unknown>;

export interface AlertRecord {
  readonly at: number;
  readonly detail: Json;
  /** Where the record was read: the catalog's key for it, so that reading it twice stores it once. */
  readonly seen?: Seen;
}

export interface Seen {
  readonly source: string;
  readonly id: string;
  /** When it happened, when that is not `at`: a cloud alarm still firing is current, but its change is older. */
  readonly at?: number;
  /** Where a person can read more, such as the incident's own page. */
  readonly link?: string;
}

/** A short stable digest of text: an id for a record that came without one. */
export const digest = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 32);

export const text = (value: unknown): string => (typeof value === 'string' ? value : '');

export const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A failure this program explains itself, so its text is safe to log. */
export class RunError extends Error {}

/**
 * Read JSON records written one after another, with or without newlines between them.
 * After text that is no record, reading resumes at the next whole record, so a damaged one never takes
 * its neighbours with it. `damaged` says whether there was such text.
 */
export function readRecords(
  source: string,
  readElsewhere: readonly RegExp[] = [],
): { records: AlertRecord[]; damaged: boolean } {
  const records: AlertRecord[] = [];
  let damaged = false;
  let done = 0;
  for (let at = source.indexOf('{'); at >= 0; at = source.indexOf('{', at)) {
    const end = objectEnd(source, at);
    const record = end < 0 ? undefined : parseRecord(source.slice(at, end), readElsewhere);
    if (record) {
      records.push(record);
      damaged ||= source.slice(done, at).trim() !== '';
      done = end;
      at = end;
    } else at++;
  }
  return { records, damaged: damaged || source.slice(done).trim() !== '' };
}

/** The end of the object that starts at `start`, or -1 when it never closes. */
function objectEnd(source: string, start: number): number {
  let depth = 0;
  let quoted = false;
  for (let i = start; i < source.length; i++) {
    const c = source[i];
    if (quoted) {
      if (c === '\\') i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return i + 1;
  }
  return -1;
}

/**
 * Read the records of the window from a log kept in `dt=YYYY-MM-DD` folders.
 * Text that can't be read may be a lost alert, so it becomes an alert that names its file.
 */
export function readWindow(folder: string, from: number, to: number, readElsewhere: readonly RegExp[] = []) {
  const records: AlertRecord[] = [];
  let unreadable = 0;
  const day = 24 * 3600_000;
  for (let d = Math.floor(from / day) * day; d <= to; d += day) {
    const partition = join(folder, `dt=${new Date(d).toISOString().slice(0, 10)}`);
    if (!existsSync(partition)) continue;
    for (const name of readdirSync(partition).sort()) {
      const file = readRecords(readFileSync(join(partition, name), 'utf8'), readElsewhere);
      records.push(...file.records.filter(({ at }) => at >= from && at <= to));
      if (file.damaged) {
        unreadable++;
        records.push({ at: Math.min(d + day - 1, to), detail: lostRecord(`${basename(partition)}/${name}`) });
      }
    }
  }
  records.sort((a, b) => a.at - b.at);
  return { records, unreadable };
}

/** Text that can't be read may be a lost alert. */
export const lostRecord = (file: string): Json => ({
  source: 'unreadable record',
  identity_key: file,
  severity: 'error',
  severity_raw: 'error',
  body: `${file} holds text that is no readable record`,
});

function parseRecord(source: string, readElsewhere: readonly RegExp[]): AlertRecord | undefined {
  try {
    const value: unknown = JSON.parse(source);
    if (!isObject(value)) return undefined;
    if (value.Type === 'Notification') return topicMessage(value, readElsewhere);
    if (!isObject(value.detail)) return undefined;
    const at = Date.parse(text(value.time));
    // The bus gives each event an id. A record without one is still stored once: its own text is its id.
    const seen = { source: 'alert log', id: text(value.id) || digest(source) };
    return Number.isNaN(at) ? undefined : { at, detail: value.detail, seen };
  } catch {
    return undefined;
  }
}

/** Whether a record of this severity raises an alert: the one rule, for the sorter and for a check's clears. */
export const raisesAlert = (severity: string) => severity !== 'info';
