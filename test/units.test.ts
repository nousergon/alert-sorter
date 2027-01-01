import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import type { Json } from '../src/log.ts';
import { parseConfig, run } from '../src/main.ts';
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
    alerts.map(({ at, detail }) => [at, detail.first_failed_at, detail.body]),
    [[4, 2, 'Failed invocations: 2. First: 1970-01-01T00:00:00.002Z. Newest: 1970-01-01T00:00:00.004Z.']],
  );
});

function alarmRun(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'units-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const now = Date.parse('2026-01-01T12:00:00Z');
  const settings = {
    log: join(dir, 'log'),
    registry: join(dir, 'registry'),
    catalog: join(dir, 'catalog'),
    report: join(dir, 'report'),
    quiet_hours: 1,
    max_gap_hours: 2,
    probe_origin: 'probe',
    served_repos: ['served'],
    units_alarm: 'down',
  };
  const day = join(settings.log, 'dt=2026-01-01');
  mkdirSync(day, { recursive: true });
  const detail = { origin: 'probe', severity: 'info', severity_raw: 'info' };
  writeFileSync(join(day, 'probe'), JSON.stringify({ time: new Date(now).toISOString(), detail }));
  mkdirSync(settings.registry);
  for (const component_id of ['mill', 'watcher']) {
    const row = {
      component_id,
      owning_repo: 'served',
      source_paths: ['src/job.py'],
      check: 'pytest',
      ...(component_id === 'mill'
        ? { origin: 'systemd:mill.service' }
        : { alert_channel: `cloudwatch:${settings.units_alarm}` }),
    };
    writeFileSync(join(settings.registry, `${component_id}.yaml`), JSON.stringify(row));
  }
  const alarm = {
    AlarmName: settings.units_alarm,
    StateValue: 'ALARM',
    StateTransitionedTimestamp: '2026-01-01T09:00:00Z',
  };
  const alarms = file(t, { MetricAlarms: [alarm], AlarmHistoryItems: [] });
  const units = join(dir, 'units');
  const config = parseConfig(JSON.stringify({ ...settings, alarms, units }));
  const catalog = (name: string) =>
    readFileSync(join(settings.catalog, name), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  return { now, settings, config, units, alarms, catalog };
}

test('one failed service gives two issues', async (t) => {
  const { now, config, units, catalog } = alarmRun(t);
  const failure = event(now, { UNIT: 'mill.service', MESSAGE_ID: failed, MESSAGE: 'failed' });
  writeFileSync(units, JSON.stringify({ events: [failure] }));
  assert.equal((await run(config, now)).faults, 1);
  const fault = catalog('faults.ndjson')[0];
  assert.deepEqual([fault.component, fault.condition, fault.treatment], ['mill', 'unit_failed', 'fix']);
  const events = catalog('events.ndjson');
  const alarm = events.find((row) => row.source === 'cloudwatch');
  assert.deepEqual([alarm.condition, alarm.severity, alarm.fault], ['down', 'info', null]);
});

test('a failed service is lost with its log', async (t) => {
  const { now, config, units, catalog } = alarmRun(t);
  writeFileSync(units, JSON.stringify({ events: [] }));
  assert.equal((await run(config, now)).faults, 0);
  rmSync(units);
  await run(config, now);
  const faults = catalog('faults.ndjson');
  assert.ok(faults.some((row) => row.component === 'watcher' && row.condition === 'down' && row.state === 'open'));
});

test('an issue of the alarm stays open', async (t) => {
  const { now, config, units, alarms, catalog } = alarmRun(t);
  await run(config, now);
  assert.ok(catalog('faults.ndjson').some((row) => row.condition === 'down' && row.state === 'open'));
  writeFileSync(units, JSON.stringify({ events: [] }));
  const clears = () => catalog('run.json')[0].clears.filter((row: Json) => row.component === 'watcher');
  assert.equal((await run({ ...config, units_alarm: 'other' }, now)).faults, 1);
  assert.deepEqual(clears(), []);
  const checkClear = async (at: number) => {
    await run(config, at);
    assert.deepEqual(clears(), [{ component: 'watcher', condition: 'down', cleared_at: new Date(at).toISOString() }]);
  };
  await checkClear(now + 1);
  writeFileSync(
    alarms,
    JSON.stringify({ MetricAlarms: [{ AlarmName: 'down', StateValue: 'OK' }], AlarmHistoryItems: [] }),
  );
  await checkClear(now + 2);
});

test('the aggregate alarm can be configured without a unit log', (t) => {
  const { settings } = alarmRun(t);
  assert.throws(() => parseConfig(JSON.stringify(settings)), /units_alarm requires units/);
});
