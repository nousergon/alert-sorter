import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { type Json, RunError } from '../src/log.ts';
import { readUnits } from '../src/units.ts';

const failed = '5eb03494b6584870a536b337290809b3';
const event = (timestamp: number, body: Json) => ({ timestamp, message: JSON.stringify({ body }) });

function file(t: TestContext, value: unknown) {
  const folder = mkdtempSync(join(tmpdir(), 'units-'));
  t.after(() => rmSync(folder, { recursive: true }));
  const path = join(folder, 'events.json');
  writeFileSync(path, JSON.stringify(value));
  return path;
}

test('a long run keeps its newest 50 lines in time order', (t) => {
  const UNIT = 'mill.service';
  const lines = Array.from({ length: 60 }, (_, i) => String(i));
  const events = lines.map((MESSAGE, i) => event(i, { UNIT, MESSAGE, MESSAGE_ID: i === 59 ? failed : undefined }));
  assert.deepEqual(readUnits(file(t, { events: events.reverse() }))(UNIT), lines.slice(-50));
});

test('a template gets only the instance that failed last, even without invocation ids', (t) => {
  const events = [
    event(2, { UNIT: 'mill@west.service', MESSAGE: 'west stopped', MESSAGE_ID: failed }),
    event(1, { UNIT: 'mill@east.service', MESSAGE: 'east jammed' }),
    event(3, { UNIT: 'mill@east.service', MESSAGE: 'east stopped', MESSAGE_ID: failed }),
  ];
  const units = readUnits(file(t, { events }));
  assert.deepEqual(units('mill@.service'), ['east jammed', 'east stopped']);
  assert.deepEqual(units('mill@west.service'), ['west stopped']);
});

test('damaged journal entries are skipped without losing readable output', (t) => {
  const UNIT = 'kiln.service';
  const events = [
    null,
    { timestamp: 1, message: '{' },
    { message: JSON.stringify({ body: { UNIT, MESSAGE: 'no time' } }) },
    event(2, { MESSAGE: 'no unit' }),
    event(3, { UNIT, MESSAGE: [65] }),
    event(4, { UNIT }),
    event(5, { UNIT, MESSAGE: 'too hot', MESSAGE_ID: failed }),
    event(6, { UNIT, MESSAGE: 'next run' }),
    event(7, { UNIT, MESSAGE: [66], MESSAGE_ID: failed }),
  ];
  assert.deepEqual(readUnits(file(t, { events }))(UNIT), ['too hot']);
});

test('an unreadable event list fails the run but an empty list does not', (t) => {
  const path = file(t, { events: [] });
  assert.equal(readUnits(path)('mill.service'), undefined);
  writeFileSync(path, '{}');
  assert.throws(() => readUnits(path), RunError);
  rmSync(path);
  assert.throws(() => readUnits(path), RunError);
});
