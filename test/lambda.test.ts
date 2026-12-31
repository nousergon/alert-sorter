import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { createDelivery, type Receipt } from '../src/alarm-delivery.ts';
import { readAlarms } from '../src/alarms.ts';
import { createHandler, handler } from '../src/lambda.ts';
import { RunError, readRecords } from '../src/log.ts';
import { alarm, alert, timestamp, writeConfig } from './lambda-fixtures.ts';

function setup(t: TestContext) {
  const registry = mkdtempSync(join(tmpdir(), 'sorter-'));
  const path = writeConfig(registry);
  const previous = process.env.ALERT_SORTER_CONFIG;
  const previousIndex = process.env.ALERT_SORTER_SEND_INDEX;
  delete process.env.ALERT_SORTER_SEND_INDEX;
  t.after(() => {
    if (previousIndex === undefined) delete process.env.ALERT_SORTER_SEND_INDEX;
    else process.env.ALERT_SORTER_SEND_INDEX = previousIndex;
    if (previous === undefined) delete process.env.ALERT_SORTER_CONFIG;
    else process.env.ALERT_SORTER_CONFIG = previous;
    rmSync(registry, { recursive: true, force: true });
  });
  process.env.ALERT_SORTER_CONFIG = path;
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

test('only ALARM can page and retries log one decision with the hourly history id', async (t) => {
  const { registry, lines } = setup(t);
  const path = join(registry, 'history.json');
  const index = join(registry, 'send.json');
  process.env.ALERT_SORTER_SEND_INDEX = index;
  for (const [value, { outcome, routes }] of Object.entries({
    ALARM: { outcome: 'incident', routes: { page: 'telegram_page', silent: 'telegram_silent', stored: 'none' } },
    OK: { outcome: 'cleared', routes: { page: 'telegram_silent', silent: 'telegram_silent', stored: 'none' } },
    INSUFFICIENT_DATA: { outcome: 'informational', routes: { page: 'none', silent: 'none', stored: 'none' } },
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
    for (const [send, delivery] of Object.entries(routes)) {
      writeFileSync(index, JSON.stringify({ version: 1, kinds: { late: { send } } }));
      const expected = {
        run_id: alarm.id,
        source: seen?.source,
        source_id: seen?.id,
        component: 'job',
        condition: 'late',
        outcome,
        delivery,
        delivery_rule: value === 'INSUFFICIENT_DATA' ? 'insufficient_data' : send,
      };
      for (let attempt = 0; attempt < 2; attempt++) {
        assert.deepEqual(await handler({ ...alarm, detail }), expected);
        assert.deepEqual(lines.splice(0), [JSON.stringify(expected)]);
      }
    }
  }
});

test('missing or malformed routes cannot look like deliberate suppression or hide an unknown sender', async (t) => {
  const { registry, lines } = setup(t);
  const index = join(registry, 'private.json');
  const detail = { ...alarm.detail, alarmName: 'other' };
  async function check(rule: string) {
    const decision = await handler({ ...alarm, detail });
    assert.equal(decision.outcome, 'fix-alert');
    assert.equal(decision.delivery, 'unresolved');
    assert.equal(decision.delivery_rule, rule);
    assert.deepEqual(lines.splice(0), [JSON.stringify(decision)]);
    assert.doesNotMatch(JSON.stringify(decision), /private/);
  }
  await check('send_index_not_configured');
  process.env.ALERT_SORTER_SEND_INDEX = index;
  await check('unreadable_send_index');
  writeFileSync(index, '{private');
  await check('invalid_send_index');
  writeFileSync(index, JSON.stringify({ version: 2, kinds: {} }));
  await check('unsupported_send_index_version');
  writeFileSync(index, JSON.stringify({ version: 1, kinds: [] }));
  await check('invalid_send_index');
  writeFileSync(index, JSON.stringify({ version: 1, kinds: {} }));
  await check('missing_alert_class');
  for (const entry of [null, {}, { send: 'private' }, { send: ['page'] }]) {
    writeFileSync(index, JSON.stringify({ version: 1, kinds: { other: entry } }));
    await check('invalid_send_entry');
  }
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

function deliverySetup(t: TestContext, send: Parameters<typeof createDelivery>[0]) {
  const { registry, lines } = setup(t);
  writeFileSync(
    join(registry, 'job.yaml'),
    'component_id: job\nalerts:\n  - {name: late, wait_until: 2025-12-30, reason: maintenance}\n  - name: late\n    action: Check the queue\n',
  );
  const index = join(registry, 'send.json');
  process.env.ALERT_SORTER_SEND_INDEX = index;
  function route(send: string) {
    writeFileSync(index, JSON.stringify({ version: 1, kinds: { late: { send } } }));
  }
  const receipts = new Map<string, Receipt | 'pending'>();
  const store: Parameters<typeof createDelivery>[1] = {
    async claim(key) {
      const previous = receipts.get(key);
      if (previous) return previous === 'pending' ? 'unknown' : previous;
      receipts.set(key, 'pending');
      return 'new';
    },
    async settle(key, result) {
      assert.equal(receipts.get(key), 'pending');
      receipts.set(key, result);
    },
  };
  return { route, receipts, store, lines, handle: createHandler(createDelivery(send, store)) };
}

test('only a page opening buzzes and a replay reuses its receipt across runs', async (t) => {
  const calls: [string, boolean][] = [];
  const { route, receipts, lines, handle } = deliverySetup(t, async (message, silent) => {
    calls.push([message, silent]);
    return { ok: true, result: 'private' };
  });
  await handle(alarm);
  route('stored');
  await handle(alarm);
  assert.equal(receipts.size, 0);
  route('page');
  const [opened, overlapping] = await Promise.all([handle(alarm), handle({ ...alarm, id: 'overlap' })]);
  assert.equal(overlapping.delivery_result, 'unknown');
  const replay = await handle({ ...alarm, id: 'retry' });
  assert.equal(opened.delivery_result, 'accepted');
  assert.deepEqual(replay, { ...opened, run_id: 'retry' });
  assert.equal(receipts.get(JSON.stringify([opened.source, opened.source_id])), 'accepted');
  assert.equal(lines.at(-1), JSON.stringify(replay));
  await handle({ ...alarm, detail: { ...alarm.detail, state: { value: 'OK', timestamp: alert.time } } });
  route('silent');
  await handle({ ...alarm, detail: { ...alarm.detail, state: { value: 'ALARM', timestamp: '2026-01-01T01:01:00Z' } } });
  assert.deepEqual(calls, [
    ['job: late opened\nCheck the queue', false],
    ['job: late cleared\nCheck the queue', true],
    ['job: late opened\nCheck the queue', true],
  ]);
  assert.doesNotMatch(lines.join(''), /private|Check the queue/);
});

test('rejection and lost answers stay visible without leaking or retrying', async (t) => {
  let calls = 0;
  const { route, receipts, lines, handle } = deliverySetup(t, async () => {
    if (++calls === 1) return { ok: false, description: 'private rejection' };
    throw new DOMException('private timeout', 'TimeoutError');
  });
  route('page');
  for (const [timestamp, result] of [
    [alarm.detail.state.timestamp, 'rejected'],
    [alert.time, 'unknown'],
  ] as const) {
    const event = { ...alarm, detail: { ...alarm.detail, state: { value: 'ALARM', timestamp } } };
    for (const id of ['first', 'retry']) {
      const decision = await handle({ ...event, id });
      assert.equal(decision.delivery_result, result);
      assert.equal(lines.shift(), JSON.stringify(decision));
      assert.doesNotMatch(JSON.stringify(decision), /private/);
    }
  }
  assert.deepEqual([...receipts.values()], ['rejected', 'unknown']);
  assert.equal(calls, 2);
});

test('a lost settlement logs unknown and leaves the claim blocking retries', async (t) => {
  let calls = 0;
  const { route, store, lines, handle } = deliverySetup(t, async () => {
    calls++;
    return { ok: true };
  });
  route('page');
  t.mock.method(store, 'settle', async () => {
    throw new Error('private store failure');
  });
  await assert.rejects(handle(alarm), { message: 'could not record alarm delivery' });
  const retry = await handle(alarm);
  assert.equal(retry.delivery_result, 'unknown');
  assert.deepEqual(lines, [JSON.stringify(retry), JSON.stringify(retry)]);
  assert.equal(calls, 1);
});
