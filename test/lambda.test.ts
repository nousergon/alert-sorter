import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { type PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { SSMClient } from '@aws-sdk/client-ssm';
import { createDelivery, type Receipt } from '../src/alarm-delivery.ts';
import { readAlarms } from '../src/alarms.ts';
import { createHandler, handler } from '../src/lambda.ts';
import { RunError, readRecords } from '../src/log.ts';
import { telegram } from '../src/telegram.ts';
import { alarm, alert, sendIndex, timestamp, writeConfig } from './lambda-fixtures.ts';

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
      writeFileSync(index, JSON.stringify(sendIndex({ late: { send } })));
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
  writeFileSync(index, JSON.stringify({ ...sendIndex({}), schema_version: 2 }));
  await check('unsupported_send_index_version');
  writeFileSync(index, JSON.stringify({ ...sendIndex({}), kinds: [] }));
  await check('invalid_send_index');
  writeFileSync(index, JSON.stringify(sendIndex({})));
  await check('missing_alert_class');
  for (const entry of [null, {}, { send: 'private' }, { send: ['page'] }]) {
    writeFileSync(index, JSON.stringify(sendIndex({ other: entry })));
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
  function route(send: string, name = 'late') {
    writeFileSync(index, JSON.stringify(sendIndex({ [name]: { send } })));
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

const handedOver = { ...alert.detail, handed_over: true };

async function telegramSetup(t: TestContext) {
  const previous = process.env;
  process.env = { ...previous, BOT_TOKEN_PARAM: 'bot', CHAT_ID_PARAM: 'chat', ALERT_SORTER_RECEIPTS: 'bucket/prefix' };
  delete process.env.THREAD_ID_PARAM;
  t.after(() => {
    process.env = previous;
  });
  const { registry } = setup(t);
  const index = join(registry, 'send.json');
  process.env.ALERT_SORTER_SEND_INDEX = index;
  writeFileSync(index, JSON.stringify(sendIndex({ failed: { send: 'silent' }, late: { send: 'page' } })));
  t.mock.method(SSMClient.prototype, 'send', async () => ({ Parameter: { Value: 'private' } }));
  const writes: (Receipt | null)[] = [];
  t.mock.method(S3Client.prototype, 'send', async ({ input }: PutObjectCommand) => {
    writes.push(JSON.parse(String(input.Body)).result);
  });
  const post = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }));
  const requests = () => post.mock.calls.map(({ arguments: [, init] }) => JSON.parse(String(init?.body)));
  return { handle: createHandler(await telegram()), post, requests, writes };
}

test('a handed-over alert shows its markup', async (t) => {
  const { handle, requests } = await telegramSetup(t);
  const body = '<b>one &amp; two</b>';
  await handle({ ...alert, detail: { ...handedOver, body, parse_mode: 'HTML' } });
  assert.equal(requests()[0].text, body);
  assert.equal(requests()[0].parse_mode, 'HTML');
});

test('a text that Telegram refuses is lost', async (t) => {
  const { handle, post, requests, writes } = await telegramSetup(t);
  post.mock.mockImplementationOnce(async () => new Response(null, { status: 400 }));
  const body = '*unfinished';
  await handle({ ...alert, detail: { ...handedOver, body, parse_mode: 'Markdown' } });
  const plain = { chat_id: 'private', text: body, disable_notification: true };
  assert.deepEqual(requests(), [{ ...plain, parse_mode: 'Markdown' }, plain]);
  assert.deepEqual(writes, [null, 'accepted']);
});

test('an alarm is read as HTML', async (t) => {
  const { handle, requests } = await telegramSetup(t);
  await handle({ ...alarm, detail: { ...alarm.detail, parse_mode: 'HTML' } });
  assert.equal('parse_mode' in requests()[0], false);
});

test('an unsupported mode causes a plain text rejection to be retried', async (t) => {
  const { handle, post, requests } = await telegramSetup(t);
  post.mock.mockImplementationOnce(async () => new Response(null, { status: 400 }));
  await assert.rejects(handle({ ...alert, detail: { ...handedOver, parse_mode: 'MarkdownV2' } }), {
    constructor: RunError,
    message: 'rejected',
  });
  assert.equal(requests().length, 1);
  assert.equal('parse_mode' in requests()[0], false);
});

test('a timeout sends a formatted alert twice', async (t) => {
  const { handle, post } = await telegramSetup(t);
  post.mock.mockImplementationOnce(async () => {
    throw new DOMException('timeout', 'TimeoutError');
  });
  await assert.rejects(handle({ ...alert, detail: { ...handedOver, parse_mode: 'HTML' } }), {
    constructor: RunError,
    message: 'unknown',
  });
  assert.equal(post.mock.callCount(), 1);
});

test('an alert that was handed over reaches nobody', async (t) => {
  const calls: [string, boolean][] = [];
  const { route, lines, handle } = deliverySetup(t, async (message, silent) => {
    calls.push([message, silent]);
    return { ok: true };
  });
  route('page', handedOver.alert_class);
  const event = { ...alert, detail: { ...handedOver, body: '<private> & body' } };
  const [first] = await Promise.all([
    handle(event),
    assert.rejects(handle(event), { constructor: RunError, message: 'unknown' }),
  ]);
  assert.equal(first.delivery_result, 'accepted');
  assert.deepEqual(await handle(event), first);
  await handle({ ...alert, id: 'cleared', detail: { ...handedOver, state: 'cleared', body: 'recovered' } });
  route('silent');
  const body = '😀'.repeat(3999);
  await handle({
    ...alert,
    id: 'silent',
    detail: { ...handedOver, alert_class: '', source: 'late', body: `${body}ab` },
  });
  assert.deepEqual(calls, [
    [event.detail.body, false],
    ['recovered', true],
    [`${body}…`, true],
  ]);
  assert.doesNotMatch(lines.join(''), /private|😀/);
});

test('a handed-over alert without a row is lost', async (t) => {
  const calls: [string, boolean][] = [];
  const { route, lines, handle } = deliverySetup(t, async (message, silent) => {
    calls.push([message, silent]);
    return { ok: true };
  });
  for (const id of ['unreadable_send_index', 'missing_alert_class', 'invalid_send_entry']) {
    if (id === 'missing_alert_class') route('stored');
    if (id === 'invalid_send_entry') route('private', handedOver.alert_class);
    const severity = id === 'invalid_send_entry' ? 'private' : 'error';
    const decision = await handle({
      ...alert,
      id,
      detail: { ...handedOver, runtime: { component_id: 'job' }, body: '', severity },
    });
    assert.equal(decision.delivery, 'telegram_page');
    assert.equal(JSON.parse(lines.shift() ?? '').delivery_rule, id);
    const expected = severity === 'private' ? 'unknown' : 'error';
    assert.deepEqual(calls.splice(0), [[`job: failed ${expected}`, false]]);
  }
});

test('an alert that its sender sent goes out twice', async (t) => {
  const { route, receipts, handle } = deliverySetup(t, async () => ({ ok: true }));
  route('page', handedOver.alert_class);
  for (const handed_over of [undefined, false, 'true', 1, null]) {
    const decision = await handle({ ...alert, detail: { ...alert.detail, handed_over } });
    assert.equal(decision.delivery, undefined);
  }
  route('stored', handedOver.alert_class);
  assert.equal((await handle({ ...alert, detail: handedOver })).delivery, 'none');
  assert.equal(receipts.size, 0);
});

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
  const [opened] = await Promise.all([
    handle(alarm),
    assert.rejects(handle({ ...alarm, id: 'overlap' }), { constructor: RunError, message: 'unknown' }),
  ]);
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

test('a rejected message or lost answer lets the handler succeed or send again on retry', async (t) => {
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
      await assert.rejects(handle({ ...event, id }), { constructor: RunError, message: result });
      const line = lines.shift() ?? '';
      assert.equal(JSON.parse(line).delivery_result, result);
      assert.equal(JSON.parse(line).run_id, id);
      assert.doesNotMatch(line, /private/);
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
  await assert.rejects(handle(alarm), { constructor: RunError, message: 'unknown' });
  assert.equal(JSON.parse(lines[0] ?? '').delivery_result, 'unknown');
  assert.deepEqual(lines, [lines[0], lines[0]]);
  assert.equal(calls, 1);
});

const probe = {
  ...alert,
  source: 'alert-sorter.probe',
  time: '2026-01-01T00:00:00Z',
  detail: {
    ...alert.detail,
    runtime: { component_id: 'alert-sorter-health-probe' },
    alert_class: 'sorter_health_probe',
    severity: 'info',
    severity_raw: 'info',
  },
};
const probeDecision = {
  run_id: probe.id,
  source: 'alert log',
  source_id: probe.id,
  component: `component_id=${probe.detail.runtime.component_id}`,
  condition: probe.detail.alert_class,
  outcome: 'informational',
};
const destination = 'https://example.invalid/private';

function probeSetup(t: TestContext) {
  const context = setup(t);
  const previous = process.env.ALERT_SORTER_HEALTH_PING_URL;
  t.after(() => {
    if (previous === undefined) delete process.env.ALERT_SORTER_HEALTH_PING_URL;
    else process.env.ALERT_SORTER_HEALTH_PING_URL = previous;
  });
  process.env.ALERT_SORTER_HEALTH_PING_URL = destination;
  t.mock.method(Date, 'now', () => Date.parse(probe.time));
  return context;
}

test('a probe acknowledges before the sorter decides', async (t) => {
  const { lines } = probeSetup(t);
  const timeout = t.mock.method(AbortSignal, 'timeout');
  const post = t.mock.method(globalThis, 'fetch', async () => {
    lines.push('POST');
    return new Response(null, { status: 204 });
  });
  const result = await handler({ ...probe, time: '2025-12-31T23:59:00Z' });
  assert.deepEqual(result, probeDecision);
  assert.deepEqual(lines, [
    JSON.stringify(result),
    'POST',
    JSON.stringify({ run_id: probe.id, health_ping: 'accepted' }),
  ]);
  assert.equal(post.mock.callCount(), 1);
  const [url, options] = post.mock.calls[0]?.arguments ?? [];
  assert.equal(String(url), destination);
  assert.deepEqual(timeout.mock.calls[0]?.arguments, [2000]);
  assert.deepEqual(options, { method: 'POST', redirect: 'error', signal: timeout.mock.calls[0]?.result });
});

test('ordinary traffic or a replay keeps the sorter looking healthy', async (t) => {
  const { path, lines } = probeSetup(t);
  const post = t.mock.method(globalThis, 'fetch', async () => new Response());
  for (const event of [
    alert,
    alarm,
    { ...probe, source: 'other' },
    { ...probe, time: '2025-12-31T23:58:59.999Z' },
    { ...probe, time: '2026-01-01T00:00:00.001Z' },
    ...[
      { runtime: { component_id: 'other' } },
      { alert_class: 'other' },
      { severity: 'INFO' },
      { severity: 'error' },
      { severity_raw: undefined },
      { state: 'cleared' },
    ].map((change) => ({ ...probe, detail: { ...probe.detail, ...change } })),
  ]) {
    const decision = await handler(event);
    assert.deepEqual(lines.splice(0), [JSON.stringify(decision)]);
  }
  for (const time of [undefined, 'invalid']) await assert.rejects(handler({ ...probe, time }), /EventBridge/);
  process.env.ALERT_SORTER_CONFIG = join(path, 'missing');
  await assert.rejects(handler(probe), /could not classify/);
  process.env.ALERT_SORTER_CONFIG = path;
  delete process.env.ALERT_SORTER_HEALTH_PING_URL;
  const decision = await handler(probe);
  assert.deepEqual(decision, probeDecision);
  assert.deepEqual(lines, [JSON.stringify(decision)]);
  assert.equal(post.mock.callCount(), 0);
});

test('a failed acknowledgement leaks its destination or changes the decision', async (t) => {
  const { lines } = probeSetup(t);
  const post = t.mock.method(globalThis, 'fetch', async () => new Response('private', { status: 503 }));
  async function check(url: string, health_ping: string) {
    process.env.ALERT_SORTER_HEALTH_PING_URL = url;
    assert.deepEqual(await handler(probe), probeDecision);
    assert.deepEqual(lines.splice(0), [
      JSON.stringify(probeDecision),
      JSON.stringify({ run_id: probe.id, health_ping }),
    ]);
  }
  for (const url of [' ', 'private', 'http://example.invalid', 'https://user:private@example.invalid'])
    await check(url, 'invalid_config');
  assert.equal(post.mock.callCount(), 0);
  await check(destination, 'failed');
  for (const error of [
    new TypeError('private redirect'),
    new DOMException('private', 'TimeoutError'),
    new TypeError('private network'),
  ]) {
    post.mock.mockImplementationOnce(async () => {
      throw error;
    });
    await check(destination, 'failed');
  }
  assert.equal(post.mock.callCount(), 4);
});

test('the key of the silence check stands in the settings or in the log', async (t) => {
  const { lines } = probeSetup(t);
  process.env.ALERT_SORTER_HEALTH_PING_URL = 'https://example.invalid/{key}/sorter';
  t.after(() => delete process.env.ALERT_SORTER_HEALTH_PING_KEY_PARAM);
  const read = t.mock.method(SSMClient.prototype, 'send', async () => ({ Parameter: { Value: 'secret' } }));
  const post = t.mock.method(globalThis, 'fetch', async (_url: URL) => new Response());
  const ping = async () => {
    await handler(probe);
    return lines.splice(0).at(-1);
  };
  const said = (health_ping: string) => JSON.stringify({ run_id: probe.id, health_ping });

  assert.equal(await ping(), said('invalid_config')); // no parameter is named
  process.env.ALERT_SORTER_HEALTH_PING_KEY_PARAM = 'name';
  assert.equal(await ping(), said('accepted'));
  assert.equal(String(post.mock.calls[0]?.arguments[0]), 'https://example.invalid/secret/sorter');
  read.mock.mockImplementation(async () => {
    throw new Error('secret');
  });
  assert.equal(await ping(), said('failed'));
  assert.equal(post.mock.callCount(), 1);
});
