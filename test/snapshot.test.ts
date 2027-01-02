import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { S3Client } from '@aws-sdk/client-s3';
import { SSMClient } from '@aws-sdk/client-ssm';
import { handler } from '../src/lambda.ts';
import { RunError } from '../src/log.ts';
import { createHandler } from '../src/snapshot.ts';
import { alarm, alert, sendIndex, writeConfig } from './lambda-fixtures.ts';

function writeInputs(cwd: string, ...args: string[]) {
  return spawnSync(process.execPath, [join(import.meta.dirname, '../src/write-event-inputs.ts'), ...args], {
    cwd,
    encoding: 'utf8',
  });
}

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'rules-'));
  const previous = process.env;
  process.env = { ...previous, TMPDIR: root, ALERT_SORTER_SNAPSHOT_BUCKET: 'bucket', ALERT_SORTER_SNAPSHOT_KEY: 'key' };
  delete process.env.BOT_TOKEN_PARAM;
  delete process.env.CHAT_ID_PARAM;
  delete process.env.THREAD_ID_PARAM;
  delete process.env.ALERT_SORTER_RECEIPTS;
  t.after(() => {
    process.env = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const lines: string[] = [];
  t.mock.method(console, 'log', (line: string) => lines.push(line));
  const path = writeConfig(root);
  const index = join(root, 'send.json');
  writeFileSync(join(root, 'other.yaml'), 'component_id: other\n');
  writeFileSync(index, JSON.stringify(sendIndex({ late: { send: 'silent' } })));
  const start = Math.floor(Date.now() / 1000) * 1000;
  const { status, stdout, stderr } = writeInputs(root, path, index);
  assert.equal(status, 0, stderr);
  const snapshot = JSON.parse(stdout);
  const before = readdirSync(root);
  return { root, path, index, snapshot, start, lines, clean: () => assert.deepEqual(readdirSync(root), before) };
}

test('the packaged writer emits a snapshot the event handler cannot use', async (t) => {
  const { root, path, index, snapshot, start, lines, clean } = setup(t);
  const request = t.mock.method(globalThis, 'fetch', async () => new Response());
  const parameters = t.mock.method(SSMClient.prototype, 'send', async () => ({}));
  const storage = t.mock.method(S3Client.prototype, 'send', async () => ({}));
  const rules_from = snapshot.generated_utc;
  assert.match(rules_from, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  assert.ok(Date.parse(rules_from) >= start && Date.parse(rules_from) <= Date.now());
  assert.deepEqual(snapshot.config, JSON.parse(readFileSync(path, 'utf8')));
  assert.deepEqual(snapshot.send_index, JSON.parse(readFileSync(index, 'utf8')));
  assert.deepEqual(Object.keys(snapshot.registry_yaml), ['job.yaml', 'other.yaml']);
  for (const name of Object.keys(snapshot.registry_yaml))
    assert.equal(snapshot.registry_yaml[name], readFileSync(join(root, name), 'utf8'));
  process.env.ALERT_SORTER_CONFIG = path;
  process.env.ALERT_SORTER_SEND_INDEX = index;
  const other = { ...alert, detail: { ...alert.detail, runtime: { component_id: 'other' } } };
  const expected = await Promise.all([other, alarm].map((event) => handler(event)));
  assert.equal(expected[0]?.component, 'other');
  delete process.env.ALERT_SORTER_CONFIG;
  delete process.env.ALERT_SORTER_SEND_INDEX;
  lines.length = 0;
  snapshot.config.registry = 'unused';
  const handle = createHandler(async (bucket, key) => {
    assert.deepEqual([bucket, key], ['bucket', 'key']);
    return JSON.stringify(snapshot);
  });
  assert.deepEqual([await handle(other), await handle(alarm)], expected);
  assert.deepEqual(
    lines.map((line) => JSON.parse(line)),
    expected.map((decision) => ({ ...decision, rules_from })),
  );
  for (const call of [request, parameters, storage]) assert.equal(call.mock.callCount(), 0);
  clean();
});

test('invalid or incomplete input emits a publishable snapshot', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'private-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(mkdtempSync(join(root, 'settings-')), 'config.json');
  const index = join(root, 'send.json');
  function refused(...args: string[]) {
    const { status, stdout, stderr } = writeInputs(root, ...args);
    assert.equal(status, 1);
    assert.equal(stdout, '');
    assert.equal(stderr, 'Could not write event inputs\n');
  }

  writeFileSync(index, '{}');
  for (const config of ['private{', 'null', '[]', '{}', '{"registry":" "}', '{"registry":"private"}']) {
    writeFileSync(path, config);
    refused(path, index);
  }
  writeFileSync(path, '{"registry":"."}');
  refused(path, index);
  const body = '\uFEFFprivate: [é\r\n';
  writeFileSync(join(root, 'a.yaml'), body);
  const { status, stdout } = writeInputs(root, path, index);
  assert.equal(status, 0);
  assert.deepEqual(JSON.parse(stdout).registry_yaml, { 'a.yaml': body });
  refused(path);
  refused(path, index, 'extra');
  writeFileSync(index, '[]');
  refused(path, index);
  writeFileSync(index, '{}');
  const invalid = join(root, 'bad name.yaml');
  writeFileSync(invalid, 'private');
  refused(path, index);
  rmSync(invalid);
  writeFileSync(join(root, 'b.yaml'), Buffer.from([0xff]));
  refused(path, index);
});

test('a file name leaves the folder', async (t) => {
  const { snapshot, lines, clean } = setup(t);
  for (const name of ['../x.yaml', 'a/b.yaml']) {
    const registry_yaml = { ...snapshot.registry_yaml, [name]: 'private' };
    const handle = createHandler(async () => JSON.stringify({ ...snapshot, registry_yaml }));
    await assert.rejects(handle(alarm), { constructor: RunError, message: 'snapshot: RunError' });
    clean();
  }
  assert.deepEqual(lines, []);
});

test('a broken snapshot gives a decision or exposes rejected input', async (t) => {
  const { snapshot, lines, clean } = setup(t);
  for (const part of [
    { version: 2 },
    { registry_yaml: {} },
    { send_index: null },
    { generated_utc: undefined },
    { generated_utc: '2026-02-30T00:00:00Z' },
    { config: null },
  ]) {
    const handle = createHandler(async () => JSON.stringify({ ...snapshot, ...part }));
    await assert.rejects(handle(alarm), { constructor: RunError, message: 'snapshot: RunError' });
  }
  await assert.rejects(createHandler(async () => 'private')(alarm), {
    constructor: RunError,
    message: 'snapshot: SyntaxError',
  });
  const refused = createHandler(async () => {
    throw new TypeError('private');
  });
  await assert.rejects(refused(alarm), { constructor: RunError, message: 'snapshot: TypeError' });
  snapshot.config.private = true;
  await assert.rejects(createHandler(async () => JSON.stringify(snapshot))(alarm), {
    constructor: RunError,
    message: 'decision: RunError',
  });
  assert.deepEqual(lines, []);
  clean();
});

test('a YAML warning exposes rejected registry text on stderr', async (t) => {
  const { snapshot, lines, clean } = setup(t);
  snapshot.registry_yaml['other.yaml'] = 'component_id: !unknown private\ninvalid: [';
  const warnings = t.mock.method(process, 'emitWarning', () => {});
  const handle = createHandler(async () => JSON.stringify(snapshot));
  await assert.rejects(handle(alarm), { constructor: RunError, message: 'decision: RunError' });
  assert.equal(warnings.mock.callCount(), 0);
  assert.deepEqual(lines, []);
  clean();
});

test('a failed registry write leaves partial rules or exposes a file name', async (t) => {
  const { snapshot, lines, clean } = setup(t);
  const registry_yaml = { ...snapshot.registry_yaml, [`${'x'.repeat(256)}.yaml`]: 'private' };
  const handle = createHandler(async () => JSON.stringify({ ...snapshot, registry_yaml }));
  await assert.rejects(handle(alarm), { constructor: RunError, message: 'files: Error' });
  assert.deepEqual(lines, []);
  clean();
});

test('one event sees the files of another', async (t) => {
  const { snapshot, clean } = setup(t);
  const handle = createHandler(async () => JSON.stringify(snapshot));
  const first = handle(alarm);
  snapshot.send_index.kinds.late.send = 'page';
  const second = handle(alarm);
  assert.deepEqual(
    (await Promise.all([first, second])).map((result) => result.delivery),
    ['telegram_silent', 'telegram_page'],
  );
  clean();
});

function configured(t: TestContext) {
  const { snapshot, lines } = setup(t);
  Object.assign(process.env, { BOT_TOKEN_PARAM: 'bot', CHAT_ID_PARAM: 'chat', ALERT_SORTER_RECEIPTS: 'bucket/prefix' });
  const parameters = t.mock.method(SSMClient.prototype, 'send', async () => ({ Parameter: { Value: 'private' } }));
  const handle = createHandler(async () => JSON.stringify(snapshot));
  return { handle, lines, parameters };
}

test('a failed parameter read leaks its error or disables delivery for later events', async (t) => {
  const { handle, lines, parameters } = configured(t);
  parameters.mock.mockImplementationOnce(async () => {
    throw new Error('private parameter');
  });
  t.mock.method(S3Client.prototype, 'send', async () => ({}));
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }));
  await assert.rejects(handle(alarm), { constructor: RunError, message: 'delivery: Error' });
  assert.deepEqual(lines, []);
  assert.equal(request.mock.callCount(), 0);
  assert.equal((await handle(alarm)).delivery_result, 'accepted');
  assert.equal(request.mock.callCount(), 1);
});

test('a token or Telegram answer leaks when delivery fails', async (t) => {
  const { handle, lines, parameters } = configured(t);
  const writes: string[] = [];
  t.mock.method(S3Client.prototype, 'send', async ({ input }: { input: { Body: string } }) => {
    writes.push(input.Body);
  });
  let attempt = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    if (++attempt === 1) return new Response('private rejection', { status: 401 });
    if (attempt === 2) throw new DOMException('private-token', 'TimeoutError');
    return new Response('private broken body');
  });
  for (const [i, expected] of ['rejected', 'unknown', 'unknown'].entries()) {
    const state = { value: 'ALARM', timestamp: new Date(i * 1000 + Date.parse(alarm.time)).toISOString() };
    await assert.rejects(handle({ ...alarm, detail: { ...alarm.detail, state } }), {
      constructor: RunError,
      message: 'decision: RunError',
    });
    assert.equal(JSON.parse(lines[i] ?? '').delivery_result, expected);
    assert.equal(JSON.parse(writes.at(-1) ?? '').result, expected);
  }
  assert.equal(parameters.mock.callCount(), 2);
  assert.equal(attempt, 3);
  assert.doesNotMatch([...lines, ...writes].join(''), /private/);
});
