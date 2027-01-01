import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import type { Json } from '../src/log.ts';
import { readUnits } from '../src/units.ts';

const failed = 'd9b373ed55a64feb8242e02dbe79a49c';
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
  assert.deepEqual(readUnits(file(t, { events: events.reverse() }), 0, 60).log(run._SYSTEMD_UNIT), lines.slice(-50));
});

test('a failure without an invocation id cannot borrow output from an earlier run', (t) => {
  const UNIT = 'mill.service';
  const service = { _SYSTEMD_UNIT: UNIT };
  const before = [
    event(1, { ...service, _SYSTEMD_INVOCATION_ID: 'one', MESSAGE: 'jammed' }),
    event(2, { UNIT, INVOCATION_ID: 'one', MESSAGE: 'failed earlier', MESSAGE_ID: failed }),
  ];
  const unnamed = [...before, event(3, { UNIT, MESSAGE: 'stopped', MESSAGE_ID: failed })];
  assert.equal(readUnits(file(t, { events: unnamed }), 0, 3).log(UNIT), undefined);
});

test('systemd messages alone cannot stand in for service output', (t) => {
  const run = { UNIT: 'mill.service', INVOCATION_ID: 'two' };
  const events = [
    event(1, { ...run, MESSAGE: 'starting' }),
    event(2, { ...run, MESSAGE: 'stopped', MESSAGE_ID: failed }),
  ];
  assert.equal(readUnits(file(t, { events }), 0, 2).log(run.UNIT), undefined);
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
  const { log: units } = readUnits(file(t, { events }), 0, 3);
  assert.deepEqual(units('mill@.service'), ['east jammed', 'east stopped']);
  assert.deepEqual(units(west), ['west jammed', 'west stopped']);
});

test('kernel lines, binary messages and repeated fields cannot hide a service failure', (t) => {
  const UNIT = 'mill.service';
  const service = { _SYSTEMD_UNIT: UNIT, _SYSTEMD_INVOCATION_ID: 'one' };
  const events = [
    event(1, { MESSAGE: 'kernel line' }),
    event(2, { ...service, MESSAGE: [0, 255] }),
    event(2, { ...service, MESSAGE: ['first', [0], null] }),
    event(3, { ...service, MESSAGE: null }),
    event(4, { ...service, MESSAGE: 'jammed', MESSAGE_ID: 'application' }),
    event(5, { ...service, MESSAGE: 'ambiguous', _SYSTEMD_INVOCATION_ID: ['one', 'two'] }),
    event(6, { UNIT, INVOCATION_ID: 'one', MESSAGE_ID: failed, MESSAGE: 'failed' }),
    event(7, { UNIT, INVOCATION_ID: ['two', 'three'], MESSAGE_ID: [], MESSAGE: 'other' }),
  ];
  const { alerts, log } = readUnits(file(t, { events }), 0, 7);
  assert.deepEqual(
    alerts.map(({ at, detail }) => [at, detail.alert_class]),
    [[6, 'unit_failed']],
  );
  assert.deepEqual(log(UNIT), ['jammed', 'failed']);
});

test('a damaged or partial export cannot pass as a quiet service or supply a partial count', (t) => {
  const run = { _SYSTEMD_UNIT: 'kiln.service', _SYSTEMD_INVOCATION_ID: 'one', MESSAGE_ID: failed, MESSAGE: 'too hot' };
  const path = file(t, { events: [] });
  const read = () => readUnits(path, 0, 10).alerts.map(({ detail }) => detail.alert_class);
  assert.deepEqual(read(), []);
  for (const bad of [
    null,
    { timestamp: 1, message: '{' },
    { message: '{}' },
    event(1, {}),
    event(-1, run),
    event(1.5, run),
    event(1, { ...run, _SYSTEMD_UNIT: 'bad name.service' }),
    event(1, { MESSAGE_ID: failed, MESSAGE: 'failed without a unit' }),
    event(2, { ...run, MESSAGE: [256] }),
    event(2, { ...run, MESSAGE: [{}] }),
    event(2, { ...run, MESSAGE: {} }),
  ]) {
    writeFileSync(path, JSON.stringify({ events: [event(1, run), bad] }));
    assert.deepEqual(read(), ['unreadable unit log']);
    assert.deepEqual(readUnits(path, 0, 10).log(run._SYSTEMD_UNIT), ['too hot']);
  }
  const damaged = Buffer.from(JSON.stringify({ events: [event(1, run)] }));
  damaged[damaged.indexOf('too hot')] = 0xff;
  for (const data of [damaged, '{}', '{"events":[', '{"events":[],"nextToken":"more"}']) {
    writeFileSync(path, data);
    assert.deepEqual(read(), ['unreadable unit log']);
  }
});

test('a scheduled restart cannot raise a failure or displace the failed run in an issue', (t) => {
  const unit = 'mill.service';
  const output = (timestamp: number) =>
    event(timestamp, {
      _SYSTEMD_UNIT: unit,
      _SYSTEMD_INVOCATION_ID: String(timestamp),
      MESSAGE: 'jammed',
      MESSAGE_ID: failed,
    });
  const restart = event(6, { UNIT: unit, MESSAGE: 'scheduled', MESSAGE_ID: '5eb03494b6584870a536b337290809b3' });
  for (const at of [1, 5]) {
    const units = readUnits(file(t, { events: [output(at), restart] }), 2, 4);
    assert.deepEqual(units.alerts, []);
    assert.deepEqual(units.log(unit), ['jammed']);
  }
  assert.deepEqual(readUnits(file(t, { events: [restart] }), 0, 6).alerts, []);
});

test('repeated failure messages count once per invocation within the window', (t) => {
  const failure = (at: number, id: string) =>
    event(at, {
      UNIT: 'mill.service',
      INVOCATION_ID: id,
      MESSAGE: 'failed',
      MESSAGE_ID: failed,
    });
  const events = [failure(4, 'two'), failure(1, 'old'), failure(3, 'one'), failure(2, 'one'), failure(5, 'later')];
  const { alerts } = readUnits(file(t, { events }), 2, 4);
  assert.deepEqual(
    alerts.map(({ at, detail }) => [at, detail.body]),
    [[4, 'Failed invocations: 2. First: 1970-01-01T00:00:00.002Z. Newest: 1970-01-01T00:00:00.004Z.']],
  );
});
