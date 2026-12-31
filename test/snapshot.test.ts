import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { handler } from '../src/lambda.ts';
import { RunError } from '../src/log.ts';
import { createHandler } from '../src/snapshot.ts';
import { alarm, alert, writeConfig } from './lambda-fixtures.ts';

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'rules-'));
  const previous = process.env;
  process.env = { ...previous, TMPDIR: root, ALERT_SORTER_SNAPSHOT_BUCKET: 'bucket', ALERT_SORTER_SNAPSHOT_KEY: 'key' };
  t.after(() => {
    process.env = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const lines: string[] = [];
  t.mock.method(console, 'log', (line: string) => lines.push(line));
  const path = writeConfig(root);
  const index = join(root, 'send.json');
  const snapshot = {
    version: 1,
    generated_utc: '2000-01-01T00:00:00Z',
    config: JSON.parse(readFileSync(path, 'utf8')),
    registry_yaml: {
      'job.yaml': readFileSync(join(root, 'job.yaml'), 'utf8'),
      'other.yaml': 'component_id: other\n',
    },
    send_index: { version: 1, kinds: { late: { send: 'silent' } } },
  };
  writeFileSync(join(root, 'other.yaml'), snapshot.registry_yaml['other.yaml']);
  writeFileSync(index, JSON.stringify(snapshot.send_index));
  const before = readdirSync(root);
  return { path, index, snapshot, lines, clean: () => assert.deepEqual(readdirSync(root), before) };
}

test('a real snapshot is refused or changes the file handler decision', async (t) => {
  const { path, index, snapshot, lines, clean } = setup(t);
  const rules_from = snapshot.generated_utc;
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
  clean();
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
