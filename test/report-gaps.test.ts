import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { sortAlerts, summarize } from '../src/sort.ts';

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'gaps-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, 'report.json');
}

function run(path?: string, runId = '123') {
  return spawnSync(process.execPath, [join(import.meta.dirname, '../src/report-gaps.ts'), ...(path ? [path] : [])], {
    encoding: 'utf8',
    env: { GITHUB_RUN_ID: runId },
  });
}

const open = (reason: string) => ({ open: true, reason });

test('open routing gaps disappear or count repeated records and closed alerts', (t) => {
  const path = setup(t);
  const missing = open('the registry row lacks check');
  const unserved = open('fixes are not drafted for example');
  const records = ['y', 'x'].map((component_id) => ({
    at: 0,
    detail: { runtime: { component_id }, alert_class: 'failed', severity: 'error', severity_raw: 'error' },
  }));
  const { firings } = sortAlerts(records, new Map(), { servedRepos: [], now: 0 });
  const items = [
    { component: 'z', outcome: 'unrouted', alerts: [missing, missing, { ...missing, open: false }, unserved] },
    { component: 'a', outcome: 'unrouted', alerts: [missing, unserved, unserved, { ...unserved, records: 5 }] },
    { component: 'b', outcome: 'fix', alerts: [open('served')] },
    { component: 'c', outcome: 'person', alerts: [open('manual')] },
    { component: 'e', outcome: 'fix-alert', alerts: [missing] },
    ...summarize(firings),
  ];
  writeFileSync(path, JSON.stringify({ items }));
  const gaps = [
    { outcome: 'fix-alert', reason: 'no registry row', count: 2, components: ['component_id=x', 'component_id=y'] },
    { outcome: 'fix-alert', reason: missing.reason, count: 1, components: ['e'] },
    { outcome: 'unrouted', reason: 'not served: example', count: 4, components: ['a', 'z'] },
    { outcome: 'unrouted', reason: missing.reason, count: 3, components: ['a', 'z'] },
  ];
  const { status, stdout, stderr } = run(path);
  assert.equal(status, 0, stderr);
  assert.deepEqual(JSON.parse(stdout), { run_id: '123', step: 'gaps', gaps });
  assert.match(stdout, /^[^\n]+\n$/);
  assert.equal(run(path).stdout, stdout);
});

test('a broken report looks like zero gaps or publishes a partial count', (t) => {
  const path = setup(t);
  function fails(result: ReturnType<typeof run>) {
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.doesNotMatch(result.stderr, /rejected/);
  }
  fails(run());
  fails(run(path));
  const item = { component: 'rejected', outcome: 'unrouted', alerts: [open('rejected')] };
  for (const invalid of [
    { ...item, component: undefined },
    { ...item, outcome: 'other' },
    { ...item, alerts: undefined },
    { ...item, alerts: [{ reason: 'rejected' }] },
    { ...item, alerts: [{ open: true }] },
    { ...item, alerts: [{ open: 'false', reason: 'rejected' }] },
  ]) {
    writeFileSync(path, JSON.stringify({ items: [item, invalid] }));
    fails(run(path));
  }
  for (const bad of ['{"rejected":', '{}']) {
    writeFileSync(path, bad);
    fails(run(path));
  }
  for (const items of [[], [{ ...item, alerts: [{ open: false, reason: 'closed' }] }]]) {
    writeFileSync(path, JSON.stringify({ items }));
    const { status, stdout, stderr } = run(path);
    assert.equal(status, 0, stderr);
    assert.deepEqual(JSON.parse(stdout), { run_id: '123', step: 'gaps', gaps: [] });
  }
  fails(run(path, ''));
});
