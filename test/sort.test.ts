import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { type Json, splitObjects } from '../src/log.ts';
import { parseConfig, run } from '../src/main.ts';
import { indexRegistry } from '../src/registry.ts';
import { sortAlerts, toAlertmanager } from '../src/sort.ts';

const HOUR = 3600_000;
const unit = (name: string) => ({ systemd_unit: `${name}.service` });
const fired = (at: number, name: string, more: Json = {}) => ({
  at,
  detail: {
    alert_class: 'job_failed',
    identity_key: 'job-1',
    severity: 'error',
    severity_raw: 'error',
    state: 'opened',
    body: 'job failed',
    runtime: unit(name),
    ...more,
  },
});
const row = (id: string, more: Json = {}): Json => ({
  component_id: id,
  owning_repo: 'served',
  origin: `systemd:${id}.timer`,
  source_paths: ['src/job.py'],
  check: 'pytest tests/test_job.py',
  ...more,
});
const rules = { servedRepos: ['served'], incidentComponents: ['drafter'] };

test('no record is lost when objects are joined, hold braces in text, or are cut short', () => {
  assert.deepEqual(splitObjects('{"a":"}\\"{"}{"b":{}}\n{"c":'), ['{"a":"}\\"{"}', '{"b":{}}', '{"c":']);
});

test('an alert is never drafted unless its row says where the code is and how to check it', () => {
  const registry = indexRegistry([
    row('good'),
    row('drafter'),
    row('elsewhere', { owning_repo: 'other' }),
    row('no-paths', { source_paths: [] }),
    row('twin-a', { origin: 'systemd:twin.service' }),
    row('twin-b', { origin: 'systemd:twin.service' }),
    row('parent'),
    row('child', { origin: 'systemd:parent.service', parent_component: 'parent' }),
    row('gone', { lifecycle: 'retired' }),
  ]);
  const outcome = (name: string, more?: Json) =>
    sortAlerts([fired(0, name, more)], registry, rules).firings.map((f) => [f.component, f.outcome]);
  assert.deepEqual(outcome('good'), [['good', 'fix']]);
  assert.deepEqual(outcome('parent'), [['parent', 'fix']]);
  assert.deepEqual(outcome('drafter'), [['drafter', 'incident']]);
  assert.deepEqual(outcome('elsewhere'), [['elsewhere', 'person']]);
  assert.deepEqual(outcome('no-paths'), [['no-paths', 'person']]);
  assert.deepEqual(outcome('good', { severity_raw: null }), [['good', 'fix-alert']]);
  assert.deepEqual(outcome('good', { runtime: null }), [['unknown sender', 'fix-alert']]);
  for (const name of ['twin', 'gone', 'nobody'])
    assert.deepEqual(outcome(name), [[`systemd_unit=${name}.service`, 'fix-alert']]);
  assert.deepEqual(outcome('good', { severity: 'info', severity_raw: 'info' }), []);
});

test('a cleared alert ends, one that fires again stays open, and one job never clears another', () => {
  const cleared = { state: 'cleared', severity: 'info', severity_raw: 'info' };
  const ends = (...records: Parameters<typeof sortAlerts>[0]) =>
    toAlertmanager(sortAlerts(records, indexRegistry([row('good')]), rules).firings, 24 * HOUR).map((a) =>
      Date.parse(a.endsAt),
    );
  assert.deepEqual(ends(fired(1, 'good'), fired(2, 'good', cleared)), [2]);
  assert.deepEqual(ends(fired(1, 'good'), fired(2, 'good', cleared), fired(3, 'good')), [3 + 24 * HOUR]);
  assert.deepEqual(ends(fired(1, 'good'), fired(2, 'good', { ...cleared, identity_key: 'job-2' })), [1 + 24 * HOUR]);
});

test('a run fails on a silent log, a refused send or a misspelled setting, and never reports ok', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'alert-sorter-'));
  const now = Date.parse('2026-01-02T01:00:00Z');
  const log = join(folder, 'log');
  mkdirSync(join(log, 'dt=2026-01-01'), { recursive: true });
  const { detail } = fired(0, 'good');
  writeFileSync(join(log, 'dt=2026-01-01', 'a'), `${JSON.stringify({ time: '2026-01-01T23:00:00Z', detail })}{"time":`);
  mkdirSync(join(folder, 'registry'));
  writeFileSync(join(folder, 'registry', 'good.yaml'), JSON.stringify(row('good')));
  const settings = {
    log,
    registry: join(folder, 'registry'),
    report: join(folder, 'report.json'),
    quiet_hours: 24,
    stale_after_hours: 7,
    served_repos: ['served'],
    incident_components: [],
  };
  const config = parseConfig(JSON.stringify(settings));

  const summary = await run(config, now);
  assert.equal(summary.outcome, 'unreadable_records');
  assert.equal(summary.fix, 1);
  assert.equal(JSON.parse(readFileSync(settings.report, 'utf8')).items[0].component, 'good');

  await assert.rejects(run(config, now + 8 * HOUR), /no record in the last 7 hours/);
  assert.throws(() => parseConfig(JSON.stringify({ ...settings, alertmanger_url: 'x' })), /alertmanger_url/);

  let status = 200;
  const received: string[] = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => {
      body += chunk;
    });
    request.on('end', () => {
      received.push(`${request.url} ${JSON.parse(body)[0].labels.component}`);
      response.writeHead(status).end();
    });
  }).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise((resolve) => server.once('listening', resolve));
  const sending = { ...config, alertmanager_url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  assert.equal((await run(sending, now)).sent, true);
  assert.deepEqual(received, ['/api/v2/alerts good']);
  status = 503;
  await assert.rejects(run(sending, now), /503/);
});
