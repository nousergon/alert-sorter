import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { alarm, alert, timestamp, writeConfig } from './lambda-fixtures.ts';

test('the handler zip is reproducible and routes both events without the checkout or dev dependencies', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'sorter-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  function build(filename: string) {
    const out = join(root, filename);
    execFileSync('npm', ['run', 'package', '--', out]);
    return out;
  }
  const zip = build('first.zip');
  assert.ok(readFileSync(zip).equals(readFileSync(build('second.zip'))));
  const cwd = join(root, 'unpacked');
  execFileSync('unzip', ['-q', zip, '-d', cwd]);
  assert.deepEqual(readdirSync(cwd).sort(), ['index.mjs', 'node_modules', 'package.json', 'src']);
  assert.deepEqual(readdirSync(join(cwd, 'node_modules')).sort(), ['.bin', 'yaml']);

  const registry = mkdtempSync(join(root, 'registry-'));
  const config = writeConfig(registry);
  const index = join(registry, 'send.json');
  writeFileSync(index, JSON.stringify({ version: 1, kinds: { late: { send: 'silent' } } }));

  execFileSync(process.execPath, ['--input-type=module'], {
    cwd,
    env: { ALERT_SORTER_CONFIG: config, ALERT_SORTER_SEND_INDEX: index },
    input: `
      import assert from 'node:assert/strict';
      import { handler } from './index.mjs';

      assert.deepEqual(await handler(${JSON.stringify(alert)}), {
        run_id: '${alert.id}', source: 'alert log', source_id: '${alert.id}',
        component: 'job', condition: 'failed', outcome: 'fix',
      });
      assert.deepEqual(await handler(${JSON.stringify(alarm)}), {
        run_id: '${alarm.id}', source: 'cloudwatch', source_id: 'late@${new Date(timestamp).toISOString()}',
        component: 'job', condition: 'late', outcome: 'incident',
        delivery: 'telegram_silent', delivery_rule: 'silent',
      });
    `,
  });
});
