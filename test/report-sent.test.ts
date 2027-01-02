import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';

function run(args: string[], runId = '42') {
  return spawnSync(process.execPath, [join(import.meta.dirname, '../src/report-sent.ts'), ...args], {
    encoding: 'utf8',
    env: { GITHUB_RUN_ID: runId },
  });
}

function events(t: TestContext, input: string) {
  const dir = mkdtempSync(join(tmpdir(), 'sent-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'events.ndjson');
  writeFileSync(path, input);
  return path;
}

function summary(path: string) {
  const { status, stdout, stderr } = run([path]);
  assert.equal(status, 0, stderr);
  assert.match(stdout, /^[^\n]+\n$/);
  return JSON.parse(stdout);
}

const delivered = (component: string, condition: string) =>
  JSON.stringify({ component, condition, sent_to: { telegram: true } });

test('rejected, unsettled and non-boolean receipts inflate Telegram deliveries', (t) => {
  const alert = { component: 'job', condition: 'late' };
  const rows = [true, false, null, 'true', 1, true].map((telegram) =>
    JSON.stringify({ ...alert, sent_to: { telegram } }),
  );
  rows.push('{}', '{"sent_to":null}', '{"sent_to":{"sns":true}}', '');
  const path = events(t, rows.join('\n \n'));
  assert.deepEqual(summary(path), { run_id: '42', step: 'sent', telegram: 2, by_alert: [{ ...alert, count: 2 }] });
});

test('the cutoff loses deliveries or breaks ties in input order', (t) => {
  const conditions = [...'abcdefghijklmnopqrstuvwxyz'];
  const rows = conditions.map((condition) => delivered('a', condition));
  rows.push(delivered('b', 'a'), delivered('z', 'a'), delivered('z', 'a'));
  const path = events(t, rows.reverse().join('\n'));
  const result = summary(path);
  assert.equal(result.telegram, 29);
  assert.deepEqual(result.by_alert, [
    { component: 'z', condition: 'a', count: 2 },
    ...conditions.slice(0, 24).map((condition) => ({ component: 'a', condition, count: 1 })),
  ]);
  assert.equal(run([path]).stdout, `${JSON.stringify(result)}\n`);
});

test('an empty catalog fails to report zero deliveries', (t) => {
  assert.deepEqual(summary(events(t, '')), { run_id: '42', step: 'sent', telegram: 0, by_alert: [] });
});

function refused(result: ReturnType<typeof run>) {
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.doesNotMatch(result.stderr, /private/);
}

test('a bad final row publishes a partial delivery count', (t) => {
  for (const last of [
    '{"private":',
    '{"component":"private","sent_to":{"telegram":true}}',
    '{"condition":"private","sent_to":{"telegram":true}}',
    '{"component":1,"condition":"private","sent_to":{"telegram":true}}',
  ]) {
    refused(run([events(t, `${delivered('job', 'late')}\n${last}`)]));
  }
});

test('missing run ID, wrong arguments or an unreadable file publish a summary', (t) => {
  const path = events(t, '');
  refused(run([path], ''));
  refused(run([]));
  refused(run([path, path]));
  refused(run([`${path}.private`]));
});
