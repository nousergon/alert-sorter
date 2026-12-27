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
  const run = { _SYSTEMD_UNIT: 'mill.service', _SYSTEMD_INVOCATION_ID: 'one' };
  const lines = Array.from({ length: 60 }, (_, i) => String(i));
  const events = lines.map((MESSAGE, i) => event(i, { ...run, MESSAGE, MESSAGE_ID: i === 59 ? failed : undefined }));
  assert.deepEqual(readUnits(file(t, { events: events.reverse() }))(run._SYSTEMD_UNIT), lines.slice(-50));
});

test('a failure or line without an invocation id does not lose the output before it', (t) => {
  const UNIT = 'mill.service';
  const service = { _SYSTEMD_UNIT: UNIT };
  const before = [
    event(1, { ...service, _SYSTEMD_INVOCATION_ID: 'one', MESSAGE: 'jammed' }),
    event(2, { ...service, MESSAGE: 'no id' }),
  ];
  const unnamed = [...before, event(3, { UNIT, MESSAGE: 'stopped', MESSAGE_ID: failed })];
  assert.deepEqual(readUnits(file(t, { events: unnamed }))(UNIT), ['jammed', 'no id', 'stopped']);
  const named = [...before, event(3, { UNIT, INVOCATION_ID: 'two', MESSAGE: 'stopped', MESSAGE_ID: failed })];
  assert.deepEqual(readUnits(file(t, { events: named }))(UNIT), ['no id', 'stopped']);
});

test('systemd messages alone are not reported as a missing log', (t) => {
  const run = { UNIT: 'mill.service', INVOCATION_ID: 'two' };
  const events = [
    event(1, { ...run, MESSAGE: 'starting' }),
    event(2, { ...run, MESSAGE: 'stopped', MESSAGE_ID: failed }),
  ];
  assert.deepEqual(readUnits(file(t, { events }))(run.UNIT), ['starting', 'stopped']);
});

test('a template keeps systemd messages alongside output from only the instance that failed last', (t) => {
  const west = 'mill@west.service';
  const east = 'mill@east.service';
  const events = [
    event(1, { _SYSTEMD_UNIT: west, _SYSTEMD_INVOCATION_ID: 'one', MESSAGE: 'west jammed' }),
    event(2, { UNIT: west, INVOCATION_ID: 'one', MESSAGE: 'west stopped', MESSAGE_ID: failed }),
    event(1, { _SYSTEMD_UNIT: east, _SYSTEMD_INVOCATION_ID: 'two', MESSAGE: 'east jammed' }),
    event(3, { UNIT: east, INVOCATION_ID: 'two', MESSAGE: 'east stopped', MESSAGE_ID: failed }),
  ];
  const units = readUnits(file(t, { events }));
  assert.deepEqual(units('mill@.service'), ['east jammed', 'east stopped']);
  assert.deepEqual(units(west), ['west jammed', 'west stopped']);
});

test('damaged journal entries are skipped without losing readable output', (t) => {
  const run = { _SYSTEMD_UNIT: 'kiln.service', _SYSTEMD_INVOCATION_ID: 'one' };
  const events = [
    null,
    { timestamp: 1, message: '{' },
    { message: JSON.stringify({ body: { ...run, MESSAGE: 'no time' } }) },
    event(2, { _SYSTEMD_INVOCATION_ID: 'one', MESSAGE: 'no unit' }),
    event(3, { ...run, MESSAGE: [65] }),
    event(4, run),
    event(5, { ...run, MESSAGE: 'too hot', MESSAGE_ID: failed }),
    event(6, { ...run, MESSAGE: 'next run' }),
    event(7, { ...run, MESSAGE: [66], MESSAGE_ID: failed }),
  ];
  assert.deepEqual(readUnits(file(t, { events }))(run._SYSTEMD_UNIT), ['too hot']);
});

test('an unreadable event list fails the run but an empty list does not', (t) => {
  const path = file(t, { events: [] });
  assert.equal(readUnits(path)('mill.service'), undefined);
  writeFileSync(path, '{}');
  assert.throws(() => readUnits(path), RunError);
  rmSync(path);
  assert.throws(() => readUnits(path), RunError);
});
