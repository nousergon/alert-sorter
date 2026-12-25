import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { clearRows, eventRows, faultKey, faultRows, tagged, writeCatalog } from '../src/catalog.ts';
import type { AlertRecord, Json } from '../src/log.ts';
import { indexRegistry } from '../src/registry.ts';
import { sortAlerts } from '../src/sort.ts';

interface Field {
  type: string;
  nullable: boolean;
  always: boolean;
}

/** Each table of docs/catalog-format.md under its heading: the document is the one home of the field list. */
function contract(): Map<string, Map<string, Field>> {
  const tables = new Map<string, Map<string, Field>>();
  let heading = '';
  for (const line of readFileSync(new URL('../docs/catalog-format.md', import.meta.url), 'utf8').split('\n')) {
    const title = /^#{2,3} (\S+)$/.exec(line);
    if (title?.[1]) heading = title[1];
    const cells = line.split('|').map((cell) => cell.trim());
    const name = /^`(\w+)`$/.exec(cells[1] ?? '')?.[1];
    if (!name || cells.length < 6) continue;
    const fields = tables.get(heading) ?? new Map<string, Field>();
    fields.set(name, { type: cells[2] ?? '', nullable: cells[3] === 'yes', always: cells[4] === 'always' });
    tables.set(heading, fields);
  }
  return tables;
}

const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Every way the rows break the table: a field it doesn't list, one it requires and lacks, or a value of another type. */
function breaches(table: string, rows: readonly unknown[], tables: Map<string, Map<string, Field>>, seen: Set<string>) {
  const fields = tables.get(table);
  assert.ok(fields, `the document has no table for ${table}`);
  const found: string[] = [];
  for (const row of rows) {
    if (typeof row !== 'object' || row === null || Array.isArray(row)) {
      found.push(`${table}: a row that is no object`);
      continue;
    }
    for (const name of Object.keys(row)) if (!fields.has(name)) found.push(`${table}.${name}: not in the document`);
    for (const [name, field] of fields) {
      if (!(name in row)) {
        if (field.always) found.push(`${table}.${name}: missing`);
        continue;
      }
      const value = (row as Record<string, unknown>)[name];
      if (value !== null && value !== undefined) seen.add(`${table}.${name}`);
      const wrong = typeError(field, value ?? null, tables, seen);
      if (wrong) found.push(`${table}.${name}: ${wrong}`);
    }
  }
  return found;
}

function typeError(field: Field, value: unknown, tables: Map<string, Map<string, Field>>, seen: Set<string>) {
  if (value === null) return field.nullable ? '' : 'null';
  const { type } = field;
  const choices = /^one of (.+)$/.exec(type)?.[1];
  if (choices)
    return choices.split(', ').includes(`\`${String(value)}\``) ? '' : `${JSON.stringify(value)} is not ${type}`;
  if (type === 'text') return typeof value === 'string' ? '' : 'not text';
  if (type === 'time')
    return typeof value === 'string' && TIME.test(value) ? '' : `${JSON.stringify(value)} is no time`;
  if (type === 'date')
    return typeof value === 'string' && DATE.test(value) ? '' : `${JSON.stringify(value)} is no date`;
  if (type === 'object') return typeof value === 'object' && !Array.isArray(value) ? '' : 'not an object';
  if (type === 'list of text')
    return Array.isArray(value) && value.every((v) => typeof v === 'string') ? '' : 'not a list of text';
  const table = /^list of (\w+)$/.exec(type)?.[1];
  if (table && Array.isArray(value)) return breaches(table, value, tables, seen).join('; ');
  return `the document's type ${type} is unknown`;
}

const HOUR = 3600_000;
const NOW = Date.parse('2026-01-02T00:00:00Z');
const iso = (at: number) => new Date(at).toISOString();
const row = (id: string, more = {}) => ({
  component_id: id,
  owning_repo: 'served',
  origin: `systemd:${id}.timer`,
  source_paths: ['src/job.py'],
  check: 'pytest',
  ...more,
});
const record = (at: number, unit: string, detail: Json): AlertRecord => ({
  at,
  detail: {
    runtime: { systemd_unit: `${unit}.service` },
    identity_key: unit,
    severity: 'error',
    severity_raw: 'error',
    body: `${unit} failed`,
    ...detail,
  },
});

/** One run's files, written by the real writer, read back as the loader reads them. */
function written(records: readonly AlertRecord[]) {
  const registry = indexRegistry([
    row('job'),
    row('waits', { alerts: [{ name: 'job_failed', wait_until: '2026-01-20', reason: 'ends with its repository' }] }),
    row('old', { lifecycle: 'retired' }),
  ]);
  const { observed } = sortAlerts(tagged('alert log', records), registry, { servedRepos: ['served'], now: NOW });
  const run = {
    run_id: `alert-sorter:${iso(NOW)}`,
    run_at: iso(NOW),
    window_start: iso(NOW - 24 * HOUR),
    clears: clearRows(observed),
  };
  const folder = mkdtempSync(join(tmpdir(), 'catalog-format-'));
  const issue = new Map([[faultKey({ component: 'job', condition: 'disk_full' }), 'https://example.org/issues/1']]);
  writeCatalog(folder, run, eventRows(observed), faultRows(observed, issue));
  const lines = (name: string): unknown[] =>
    readFileSync(join(folder, name), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line): unknown => JSON.parse(line));
  return { faults: lines('faults.ndjson'), events: lines('events.ndjson'), runs: lines('run.json') };
}

test('a field the writer adds, drops or renames without the document fails the contract', () => {
  const tables = contract();
  const seen = new Set<string>();
  // A fault that opens and clears, one still open, one waiting, a clear of an alert from before the window, a
  // check's result in time that names the conditions still raised, and a retired component.
  const { faults, events, runs } = written([
    record(NOW - 5 * HOUR, 'job', { alert_class: 'job_failed', run_id: 'run-1', channels: { telegram: true } }),
    record(NOW - 4 * HOUR, 'job', { alert_class: 'job_failed', state: 'cleared' }),
    record(NOW - 3 * HOUR, 'job', { alert_class: 'disk_full' }),
    record(NOW - 3 * HOUR, 'waits', { alert_class: 'job_failed' }),
    record(NOW - 2 * HOUR, 'job', { alert_class: 'memory_low', state: 'cleared' }),
    record(NOW - 2 * HOUR, 'job', { alert_class: 'check_failed', state: 'cleared', raised: ['disk_full'] }),
    record(NOW - HOUR, 'old', { alert_class: 'job_failed' }),
    {
      ...record(NOW - HOUR, 'job', { alert_class: 'page' }),
      seen: { source: 'incidents', id: 'x', link: 'https://example.org/x' },
    },
  ]);
  assert.ok(faults.length && events.length && runs.length === 1);
  const found = [
    ...breaches('faults.ndjson', faults, tables, seen),
    ...breaches('events.ndjson', events, tables, seen),
    ...breaches('run.json', runs, tables, seen),
  ];
  assert.deepEqual(found, []);
  // Each field the document lists is one the writer gives, so the document can't keep a field the writer dropped.
  const listed = [...tables].flatMap(([table, fields]) => [...fields.keys()].map((name) => `${table}.${name}`));
  assert.deepEqual(
    listed.filter((name) => !seen.has(name)),
    [],
  );
});

test('a run with no faults still writes run.json with its window', () => {
  const tables = contract();
  const { faults, events, runs } = written([]);
  assert.deepEqual([faults, events], [[], []]);
  assert.deepEqual(breaches('run.json', runs, tables, new Set()), []);
  assert.equal((runs[0] as { window_start: string }).window_start, iso(NOW - 24 * HOUR));
});
