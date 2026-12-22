import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readChecks } from '../src/checks.ts';
import { type Json, readRecords } from '../src/log.ts';
import { parseConfig, run } from '../src/main.ts';
import { indexRegistry } from '../src/registry.ts';
import { sortAlerts, summarize, toAlertmanager } from '../src/sort.ts';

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
const rules = { servedRepos: ['served'] };

test('a damaged record never hides itself or the whole records around it', () => {
  const one = '{"time":"2026-01-01T00:00:00Z","detail":{"n":1,"body":"}\\"{"}}';
  const two = one.replace('"n":1', '"n":2');
  const read = (source: string) => {
    const { records, damaged } = readRecords(source);
    return [damaged, ...records.map(({ detail }) => detail.n)];
  };
  assert.deepEqual(read(`${one}${two}\n`), [false, 1, 2]);
  for (const cut of [10, 45, 60, one.length - 1]) {
    assert.deepEqual(read(`${one}${one.slice(0, cut)}${two}`), [true, 1, 2], `cut at ${cut}`);
    assert.deepEqual(read(`${one.slice(cut)}${two}`), [true, 2], `cut before ${cut}`);
    assert.deepEqual(read(`${one}${two.slice(0, cut)}`), [true, 1], `cut at the end, ${cut}`);
  }
  assert.deepEqual(read(`{"detail":{}}${two}`), [true, 2]);
});

test('an alert is never drafted unless its row says where the code is and how to check it', () => {
  const registry = indexRegistry([
    row('good'),
    row('drafter', { alerts: [{ goes_to: 'incident', action: 'Restart it.' }] }),
    row('mixed', { alerts: [{ name: 'job_failed', goes_to: 'person', action: 'Look.' }] }),
    row('both', {
      alerts: [
        { goes_to: 'person', action: 'Look.' },
        { name: 'feed', goes_to: 'incident', action: 'Stop it.' },
      ],
    }),
    row('garbled', { alerts: 'job_failed' }),
    row('blank', { alerts: null }),
    row('elsewhere', { owning_repo: 'other' }),
    row('no-paths', { source_paths: ['', null] }),
    row('no-check', { check: ' ' }),
    row('twin-a', { origin: 'systemd:twin.service' }),
    row('twin-b', { origin: 'systemd:twin.service' }),
    row('parent'),
    row('child', { origin: 'systemd:parent.service', parent_component: 'parent' }),
    row('template', { origin: 'systemd:worker@.service' }),
    row('gone', { lifecycle: 'retired' }),
  ]);
  const outcome = (name: string, more?: Json) =>
    sortAlerts([fired(0, name, more)], registry, rules).firings.map((f) => [f.component, f.outcome]);
  assert.deepEqual(outcome('good'), [['good', 'fix']]);
  assert.deepEqual(outcome('worker@one.service'), [['template', 'fix']]);
  assert.deepEqual(outcome('parent'), [['parent', 'fix']]);
  assert.deepEqual(outcome('drafter'), [['drafter', 'incident']]);
  assert.deepEqual(outcome('mixed'), [['mixed', 'person']]);
  assert.deepEqual(outcome('mixed', { alert_class: 'other' }), [['mixed', 'fix']]);
  assert.deepEqual(outcome('mixed', { alert_class: 'other', source: 'job_failed' }), [['mixed', 'person']]);
  assert.deepEqual(outcome('both'), [['both', 'person']]);
  assert.deepEqual(outcome('both', { alert_class: null, source: 'feed' }), [['both', 'incident']]);
  assert.deepEqual(outcome('garbled'), [['garbled', 'person']]);
  assert.deepEqual(outcome('blank'), [['blank', 'person']]);
  assert.deepEqual(outcome('elsewhere'), [['elsewhere', 'person']]);
  assert.deepEqual(outcome('no-paths'), [['no-paths', 'person']]);
  assert.deepEqual(outcome('no-check'), [['no-check', 'person']]);
  assert.deepEqual(outcome('good', { alert_class: null }), [['good', 'fix-alert']]);
  assert.deepEqual(outcome('good', { severity_raw: null }), [['good', 'fix-alert']]);
  assert.deepEqual(outcome('good', { runtime: null }), [['unknown sender', 'fix-alert']]);
  for (const name of ['twin', 'gone', 'nobody'])
    assert.deepEqual(outcome(name), [[`systemd_unit=${name}.service`, 'fix-alert']]);
  assert.deepEqual(outcome('good', { severity: 'info', severity_raw: 'info' }), []);
});

test('a failure that a watcher reports belongs to the component that failed, not to the watcher', () => {
  const registry = indexRegistry([row('watchdog'), row('job', { owning_repo: 'other' })]);
  const watched = { ...rules, watchers: { 'watchdog.service': /^not answering: (.+\.(?:service|timer))$/ } };
  const about = (body: string) =>
    sortAlerts([fired(0, 'watchdog', { body, identity_key: 'cut-sho' })], registry, watched).firings.map((f) => [
      f.component,
      f.outcome,
    ]);
  assert.deepEqual(about('not answering: job.timer'), [['job', 'person']]);
  assert.deepEqual(about('not answering: job.service'), [['job', 'person']]);
  assert.deepEqual(about('not answering: stranger.timer'), [['watchdog', 'fix']]);
  assert.deepEqual(about('disk full'), [['watchdog', 'fix']]);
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

test('two alerts that a sender gave no identity are both kept, with their messages', () => {
  const anonymous = { identity_key: null, severity: 'warning', severity_raw: 'warning' };
  const { firings } = sortAlerts(
    [
      fired(1, 'good', { ...anonymous, body: 'morning job failed' }),
      fired(2, 'good', { ...anonymous, body: 'evening job failed' }),
      fired(3, 'good', { ...anonymous, body: 'evening job failed', severity_raw: null }),
    ],
    indexRegistry([row('good')]),
    rules,
  );
  const workers = ['worker@one', 'worker@two'].map((name) => fired(1, name, { ...anonymous, body: 'worker failed' }));
  const template = indexRegistry([row('worker', { origin: 'systemd:worker@.service' })]);
  assert.equal(sortAlerts(workers, template, rules).firings.length, 2);
  const alerts = summarize(firings).flatMap((group) => group.alerts.map((a) => [group.outcome, a.message, a.records]));
  assert.deepEqual(alerts, [
    ['fix', 'morning job failed', 1],
    ['fix-alert', 'evening job failed', 2],
  ]);
});

test('a check that fails quietly or stops becomes an alert, and one that is off or accepted does not', () => {
  const folder = mkdtempSync(join(tmpdir(), 'alert-sorter-checks-'));
  const now = 100 * HOUR;
  const write = (name: string, content: string) => {
    mkdirSync(join(folder, name));
    writeFileSync(join(folder, name, 'latest.json'), content);
  };
  const result = (check_id: string, hoursAgo: number, more: Json = {}) =>
    write(
      check_id,
      JSON.stringify({
        check_id,
        status: 'ok',
        ran_at: new Date(now - hoursAgo * HOUR).toISOString(),
        cadence_minutes: 60,
        ...more,
      }),
    );
  write('other', '{"rows": 3}');
  assert.throws(() => readChecks(folder, new Set(), now), /no check result/);
  const findings = [{ key: 'disk', detail: 'full' }];
  result('fine', 2);
  result('failed', 1, { status: 'error', summary: '1 of 2 ok', findings });
  result('warned', 1, { status: 'attention', component_id: 'failed' });
  result('stopped', 3);
  result('undated', 1, { ran_at: null, cadence_minutes: null });
  result('accepted', 1, { status: 'attention', acknowledged_reason: 'known' });
  result('off', 3, { status: 'error' });
  result('stranger', 1, { status: 'broken' });
  write('torn', '{"check_id":');
  const registry = indexRegistry(['fine', 'failed', 'stopped', 'undated', 'accepted'].map((id) => row(id)));
  const { firings } = sortAlerts(readChecks(folder, new Set(['off']), now), registry, rules);
  assert.deepEqual(
    firings.map((f) => [f.instance, f.component, f.condition, f.severity, f.outcome]),
    [
      ['failed', 'failed', 'check_failed', 'error', 'fix'],
      ['stopped', 'stopped', 'check_overdue', 'error', 'fix'],
      ['stranger', 'component_id=stranger', 'check_failed', 'error', 'fix-alert'],
      ['torn/latest.json', 'unknown sender', 'unreadable record', 'error', 'fix-alert'],
      ['undated', 'undated', 'check_overdue', 'error', 'fix'],
      ['warned', 'failed', 'check_failed', 'warning', 'fix'],
    ],
  );
  assert.equal(firings[0]?.message, '1 of 2 ok\ndisk: full');
});

test('a run fails without proof that the log was written, on a refused send or a misspelled setting, and never reports ok', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'alert-sorter-'));
  const now = Date.parse('2026-01-02T01:00:00Z');
  const log = join(folder, 'log');
  mkdirSync(join(log, 'dt=2026-01-01'), { recursive: true });
  const { detail } = fired(0, 'good');
  const line = (extra: Json) => JSON.stringify({ time: '2026-01-01T23:00:00Z', detail: extra });
  const probe = line({ origin: 'probe', severity: 'info', severity_raw: 'info' });
  writeFileSync(join(log, 'dt=2026-01-01', 'a'), `${probe}${line(detail)}{"time":`);
  mkdirSync(join(folder, 'registry'));
  writeFileSync(join(folder, 'registry', 'good.yaml'), JSON.stringify(row('good')));
  const settings = {
    log,
    registry: join(folder, 'registry'),
    report: join(folder, 'report.json'),
    quiet_hours: 6,
    probe_origin: 'probe',
    max_gap_hours: 7,
    served_repos: ['served'],
  };
  const config = parseConfig(JSON.stringify(settings));

  const summary = await run(config, now);
  assert.equal(summary.outcome, 'ok');
  assert.equal(summary.unreadable, 1);
  assert.equal(summary.fix, 1);
  const messages = JSON.parse(readFileSync(settings.report, 'utf8')).items.map((item: Json) => [
    item.outcome,
    (item.alerts as Json[])[0]?.message,
  ]);
  assert.deepEqual(messages, [
    ['fix', 'job failed'],
    ['fix-alert', 'dt=2026-01-01/a holds text that is no readable record'],
  ]);

  await assert.rejects(run({ ...config, quiet_hours: 24 }, now), /more than 7 hours without a test alert/);
  assert.equal(existsSync(settings.report), false);
  await assert.rejects(run({ ...config, log: join(folder, 'nowhere') }, now), /no test alert/);
  await assert.rejects(run({ ...config, probe_origin: 'other' }, now), /no test alert/);
  writeFileSync(join(folder, 'config.json'), JSON.stringify(settings));
  const command = (...end: string[]) =>
    spawnSync(process.execPath, [join(import.meta.dirname, '../src/main.ts'), join(folder, 'config.json'), ...end])
      .status;
  assert.equal(command('2026-01-02T01:00:00Z'), 0); // the log's own time, not the clock's
  assert.equal(command(), 1);
  assert.equal(command('9999-01-01T00:00:00Z'), 1);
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

  writeFileSync(join(folder, 'registry', 'bad.yaml'), 'a: private: words');
  await assert.rejects(run(config, now), { message: 'registry file bad.yaml is not a readable YAML mapping' });
});
