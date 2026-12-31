import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { readAlarms } from '../src/alarms.ts';
import { handler } from '../src/lambda.ts';
import { RunError, readRecords } from '../src/log.ts';

const alert = {
  id: 'event-1',
  time: '2026-01-01T01:00:00Z',
  detail: {
    runtime: { systemd_unit: 'watch.service' },
    alert_class: 'failed',
    severity: 'error',
    severity_raw: 'error',
    body: 'private body: worker.service',
  },
};
const timestamp = '2026-01-01T00:59:59.123+0000';
const alarm = {
  id: 'event-2',
  time: alert.time,
  source: 'aws.cloudwatch',
  'detail-type': 'CloudWatch Alarm State Change',
  detail: { alarmName: 'late', state: { value: 'ALARM', timestamp, reason: 'private reason' } },
};

function setup(t: TestContext) {
  const registry = mkdtempSync(join(tmpdir(), 'sorter-'));
  const path = join(registry, 'config.json');
  const previous = process.env.ALERT_SORTER_CONFIG;
  t.after(() => {
    if (previous === undefined) delete process.env.ALERT_SORTER_CONFIG;
    else process.env.ALERT_SORTER_CONFIG = previous;
    rmSync(registry, { recursive: true, force: true });
  });
  process.env.ALERT_SORTER_CONFIG = path;
  writeFileSync(
    join(registry, 'job.yaml'),
    'component_id: job\norigin: systemd:worker.service\nowning_repo: served\nsource_paths: [src]\ncheck: test\n',
  );
  writeFileSync(
    path,
    JSON.stringify({
      registry,
      log: registry,
      report: join(registry, 'report'),
      quiet_hours: 24,
      probe_origin: 'probe',
      max_gap_hours: 2,
      served_repos: ['served'],
      watchers: { 'watch.service': ': (.+)$' },
      rows: { job: { alerts: [{ name: 'late', goes_to: 'incident' }] } },
    }),
  );
  const lines: string[] = [];
  t.mock.method(console, 'log', (line: string) => lines.push(line));
  return { registry, path, lines };
}

test('a replay keeps the hourly alert id and routes the watched unit without logging its body', async (t) => {
  const { lines } = setup(t);
  const seen = readRecords(JSON.stringify(alert)).records[0]?.seen;
  const expected = {
    run_id: alert.id,
    source: seen?.source,
    source_id: seen?.id,
    component: 'job',
    condition: 'failed',
    outcome: 'fix',
  };
  assert.deepEqual(await handler(alert), expected);
  assert.deepEqual(await handler(alert), expected);
  assert.deepEqual(
    lines.map((line) => JSON.parse(line)),
    [expected, expected],
  );
  const unknown = await handler({ ...alert, detail: { ...alert.detail, runtime: { component_id: 'other' } } });
  assert.equal(unknown.outcome, 'fix-alert');
});

test('missing, blank or non-string severity produces a fix-alert decision instead of rejecting the event', async (t) => {
  const { lines } = setup(t);
  for (const severity of [undefined, ' ', 1]) {
    const event = JSON.parse(JSON.stringify({ ...alert, detail: { ...alert.detail, severity } }));
    const decision = await handler(event);
    assert.equal(decision.outcome, 'fix-alert');
    assert.equal(lines.shift(), JSON.stringify(decision));
  }
});

test('only ALARM fires and each change keeps its history id even when the bus time differs', async (t) => {
  const { registry, lines } = setup(t);
  const path = join(registry, 'history.json');
  for (const [value, outcome] of Object.entries({
    ALARM: 'incident',
    OK: 'cleared',
    INSUFFICIENT_DATA: 'informational',
  })) {
    writeFileSync(
      path,
      JSON.stringify({
        MetricAlarms: [{ AlarmName: 'late', StateValue: value, StateTransitionedTimestamp: timestamp }],
        AlarmHistoryItems: [
          {
            AlarmName: 'late',
            HistoryItemType: 'StateUpdate',
            Timestamp: new Date(timestamp).toISOString(),
            HistoryData: JSON.stringify({ newState: { stateValue: value } }),
          },
        ],
      }),
    );
    const seen = readAlarms(path, 0, Date.parse(alert.time))[0]?.seen;
    const detail = { ...alarm.detail, state: { ...alarm.detail.state, value } };
    const decision = await handler({ ...alarm, detail });
    assert.deepEqual(decision, {
      run_id: alarm.id,
      source: seen?.source,
      source_id: seen?.id,
      component: 'job',
      condition: 'late',
      outcome,
    });
    assert.equal(lines.shift(), JSON.stringify(decision));
  }
  assert.deepEqual(lines, []);
});

test('invalid events and missing or unreadable settings fail without exposing input or file errors', async (t) => {
  const { path, lines } = setup(t);
  for (const event of [
    null,
    { ...alert, id: '' },
    { ...alert, time: 'private' },
    { ...alert, time: '2026-02-30T00:00:00Z' },
    { ...alert, detail: {} },
    { ...alert, source: 'aws.other' },
    { ...alert, detail: { severity: 'error' } },
    { ...alarm, 'detail-type': 'other' },
    { ...alarm, detail: { ...alarm.detail, alarmName: ' ' } },
    ...[
      { value: 'constructor', timestamp },
      { value: 'OK', timestamp: 'private' },
      { value: 'OK', timestamp: '1' },
    ].map((state) => ({
      ...alarm,
      detail: { ...alarm.detail, state },
    })),
  ])
    await assert.rejects(handler(event), { name: 'Error', message: /EventBridge/ });
  writeFileSync(path, '{"private":1}');
  for (const file of [path, join(path, 'private')]) {
    process.env.ALERT_SORTER_CONFIG = file;
    await assert.rejects(handler(alert), (error) => error instanceof RunError && !error.message.includes('private'));
  }
  delete process.env.ALERT_SORTER_CONFIG;
  await assert.rejects(handler(alert), /ALERT_SORTER_CONFIG/);
  assert.deepEqual(lines, []);
});
