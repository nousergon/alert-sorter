import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';

function reportPath(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'treatment-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, 'report.json');
}

function run(args: string[], runId = '42') {
  return spawnSync(process.execPath, [join(import.meta.dirname, '../src/report-treatment.ts'), ...args], {
    encoding: 'utf8',
    env: { GITHUB_RUN_ID: runId },
  });
}

test('a clean report fails or one treatment failure hides another', (t) => {
  const path = reportPath(t);
  for (const unreached of [[], ['worker/late', 'api/*']]) {
    for (const ended_waits of [[], ['queue/stalled', 'job/failed']]) {
      writeFileSync(path, JSON.stringify({ unreached, ended_waits, open: 2 }));
      const { status, stdout, stderr } = run([path]);
      const summary = { run_id: '42', step: 'unreached', entries: unreached, ended_waits };
      assert.equal(stdout, `${JSON.stringify(summary)}\n`);
      let errors = '';
      if (unreached.length) errors += `::error::alerts for a person that reach nobody: ${JSON.stringify(unreached)}\n`;
      if (ended_waits.length)
        errors += `::error::known waits that ended while the alert still fires: ${JSON.stringify(ended_waits)}\n`;
      assert.equal(stderr, errors);
      assert.equal(status, errors ? 1 : 0);
    }
  }
});

function rejected(result: ReturnType<typeof run>) {
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '::error::expected GITHUB_RUN_ID and one valid treatment report\n');
}

test('a missing or malformed treatment result passes as clean or leaks partial input', (t) => {
  const path = reportPath(t);
  for (const body of ['null', '[]', '{"unreached":[],"ended_waits":[]']) {
    writeFileSync(path, body);
    rejected(run([path]));
  }
  for (const field of ['unreached', 'ended_waits']) {
    for (const bad of [undefined, null, 'private', ['private', 1], ['private', '']]) {
      writeFileSync(path, JSON.stringify({ unreached: [], ended_waits: [], [field]: bad }));
      rejected(run([path]));
    }
  }
});

test('an unreadable report or missing run context produces a summary', (t) => {
  const path = reportPath(t);
  rejected(run([]));
  rejected(run([path]));
  writeFileSync(path, JSON.stringify({ unreached: [], ended_waits: [] }));
  rejected(run([path, path]));
  rejected(run([path], ''));
});
