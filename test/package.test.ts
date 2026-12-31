import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { alarm, alert, sendIndex, timestamp, writeConfig } from './lambda-fixtures.ts';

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

  execFileSync(process.execPath, ['--input-type=module'], {
    cwd,
    env: { TMPDIR: root, ALERT_SORTER_SNAPSHOT_BUCKET: 'bucket', ALERT_SORTER_SNAPSHOT_KEY: 'key' },
    input: `
      import assert from 'node:assert/strict';
      import * as entry from './index.mjs';
      import { createHandler, handler as snapshot } from './src/snapshot.ts';

      assert.deepEqual(Object.keys(entry), ['handler']);
      assert.equal(typeof entry.handler, 'function');
      assert.equal(entry.handler, snapshot);
      const handler = createHandler(async () => JSON.stringify({
        version: 1, generated_utc: '${alert.time}',
        config: ${readFileSync(config, 'utf8')},
        registry_yaml: { 'job.yaml': ${JSON.stringify(readFileSync(join(registry, 'job.yaml'), 'utf8'))} },
<<<<<<< HEAD
        send_index: ${JSON.stringify(sendIndex({ late: { send: 'silent' } }))},
=======
        send_index: { version: 1, kinds: { late: { send: 'silent' } } },
>>>>>>> f783d1f888463bfa8be348532870cd0f3a6533ca
      }));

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
