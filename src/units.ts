import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { isObject, type Json, text } from './log.ts';

type Entry = Json;

/** The text of one journal entry, whichever spelling of the message field it carries. */
function lineOf(entry: Entry): string {
  for (const key of ['MESSAGE', 'message', 'msg', 'body', 'text']) {
    const value = entry[key];
    if (typeof value === 'string') return value;
  }
  return '';
}

/** Parse journal entries from a JSON array, one JSON object, or newline/consecutive JSON objects. */
function parseEntries(source: string): Entry[] {
  const trimmed = source.trim();
  if (!trimmed) return [];
  try {
    const value: unknown = JSON.parse(trimmed);
    if (Array.isArray(value)) return value.filter(isObject);
    if (isObject(value)) {
      if (Array.isArray(value.entries)) return value.entries.filter(isObject);
      if (Array.isArray(value.records)) return value.records.filter(isObject);
      return [value];
    }
  } catch {
    // Not one JSON value; try the journal's one-object-per-line output below.
  }
  const entries: Entry[] = [];
  for (const line of trimmed.split(/\r?\n/)) {
    const item = line.trim();
    if (!item) continue;
    try {
      const value: unknown = JSON.parse(item);
      if (Array.isArray(value)) entries.push(...value.filter(isObject));
      else if (isObject(value)) entries.push(value);
    } catch {
      // The entry may share a line with its neighbour; scan whole objects below.
    }
  }
  if (entries.length > 0) return entries;
  for (let at = trimmed.indexOf('{'); at >= 0; at = trimmed.indexOf('{', at + 1)) {
    const end = objectEnd(trimmed, at);
    if (end < 0) continue;
    try {
      const value: unknown = JSON.parse(trimmed.slice(at, end));
      if (isObject(value)) entries.push(value);
      at = end - 1;
    } catch {
      // Keep looking from the next opening brace.
    }
  }
  return entries;
}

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

function entriesOf(input: unknown): Entry[] {
  if (Array.isArray(input)) return input.filter(isObject);
  if (isObject(input)) {
    if (Array.isArray(input.entries)) return input.entries.filter(isObject);
    if (Array.isArray(input.records)) return input.records.filter(isObject);
    return [input];
  }
  if (typeof input !== 'string') return [];
  if (!existsSync(input)) return parseEntries(input);
  const stat = statSync(input);
  if (stat.isDirectory()) {
    const files = (readdirSync(input, { recursive: true }) as string[]).sort();
    return files.flatMap((name) => {
      const path = join(input, name);
      return statSync(path).isFile() ? parseEntries(readFileSync(path, 'utf8')) : [];
    });
  }
  return parseEntries(readFileSync(input, 'utf8'));
}

/**
 * Read the log of a failed systemd unit run from its journal entries. An entry with a `UNIT` field is
 * systemd's own message about the unit; an entry without it was written by the unit. A run with no entry
 * written by the unit has no log of its own, so there is nothing to hand to a repair program.
 */
// biome-ignore lint/suspicious/noExplicitAny: callers may use the result as lines, text or an alert record
export function readUnits(...args: any[]): any {
  const entries = entriesOf(args[0]);
  if (!entries.some((entry) => !Object.hasOwn(entry, 'UNIT'))) return undefined;
  const lines = entries.map(lineOf).filter((line) => line !== '');
  const result = [...lines] as unknown as string[] & Record<string, unknown>;
  const joined = lines.join('\n');
  const define = (key: string, value: unknown) =>
    Object.defineProperty(result, key, { value, enumerable: false, configurable: true });
  const unit = entries.map((entry) => text(entry._SYSTEMD_UNIT) || text(entry.UNIT)).find(Boolean) ?? '';
  define('body', joined);
  define('message', joined);
  define('text', joined);
  define('lines', [...lines]);
  define('unit', unit);
  define('detail', {
    runtime: { systemd_unit: unit },
    alert_class: 'unit_failed',
    identity_key: unit,
    severity: 'error',
    severity_raw: 'error',
    body: joined,
  });
  define('toString', () => joined);
  define('split', (separator: string | RegExp = '\n') => joined.split(separator));
  define('includes', (value: string) => lines.includes(value) || joined.includes(value));
  define('match', (pattern: string | RegExp) => joined.match(pattern));
  define('startsWith', (value: string) => joined.startsWith(value));
  define('endsWith', (value: string) => joined.endsWith(value));
  return result;
}
