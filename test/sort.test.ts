import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { readChecks } from '../src/checks.ts';
import { INCIDENT_ROW, readIncidents } from '../src/incidents.ts';
import { fileIssues, type IssueConfig } from '../src/issues.ts';
import { type Json, RunError, readRecords } from '../src/log.ts';
import { parseConfig, run } from '../src/main.ts';
import { indexRegistry } from '../src/registry.ts';
import { sortAlerts, summarize } from '../src/sort.ts';
import { readUnits, type Units } from '../src/units.ts';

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
const rules = { servedRepos: ['served'], now: 0 };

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

test('an alert is never drafted unless its row says where the code is and how to check it, and a send decision never stops a repair', () => {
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
    row('sender', { alerts: [{ name: 'job_failed', send: 'stored' }] }),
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
  assert.deepEqual(outcome('sender'), [['sender', 'fix']]);
  assert.deepEqual(outcome('garbled'), [['garbled', 'person']]);
  assert.deepEqual(outcome('blank'), [['blank', 'person']]);
  assert.deepEqual(outcome('elsewhere'), [['elsewhere', 'unrouted']]);
  assert.deepEqual(outcome('no-paths'), [['no-paths', 'unrouted']]);
  assert.deepEqual(outcome('no-check'), [['no-check', 'unrouted']]);
  assert.deepEqual(outcome('good', { alert_class: null }), [['good', 'fix-alert']]);
  assert.deepEqual(outcome('good', { severity_raw: null }), [['good', 'fix-alert']]);
  assert.deepEqual(outcome('good', { runtime: null }), [['unknown sender', 'fix-alert']]);
  for (const name of ['twin', 'nobody'])
    assert.deepEqual(outcome(name), [[`systemd_unit=${name}.service`, 'fix-alert']]);
  assert.deepEqual(outcome('gone'), []);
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
  assert.deepEqual(about('not answering: job.timer'), [['job', 'unrouted']]);
  assert.deepEqual(about('not answering: job.service'), [['job', 'unrouted']]);
  assert.deepEqual(about('not answering: stranger.timer'), [['watchdog', 'fix']]);
  assert.deepEqual(about('disk full'), [['watchdog', 'fix']]);
});

test('a cleared alert ends, one that fires again stays open, and one job never clears another', () => {
  const cleared = { state: 'cleared', severity: 'info', severity_raw: 'info' };
  const ends = (...records: Parameters<typeof sortAlerts>[0]) =>
    sortAlerts(records, indexRegistry([row('good')]), rules).firings.map((f) => [f.clearedAt, f.flapped]);
  assert.deepEqual(ends(fired(1, 'good'), fired(2, 'good', cleared)), [[2, false]]);
  assert.deepEqual(ends(fired(1, 'good'), fired(2, 'good', cleared), fired(3, 'good')), [[undefined, true]]);
  assert.deepEqual(ends(fired(1, 'good'), fired(2, 'good', { ...cleared, identity_key: 'job-2' })), [
    [undefined, false],
  ]);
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

/** A tracker in memory. `at` is the end of the log; GitHub's clock is a little later. */
function tracker(units?: Units) {
  const comments: unknown[] = [];
  const labelPosts: Json[] = [];
  const issues: Json[] = [];
  const files = ['src/job.py', 'src/pack/a.py', 'src/pack/b.py'];
  const live = new Map<string, string>();
  let at = 0;
  const call = async (method: string, path: string, body: Json = {}) => {
    const issue = issues[Number(/issues\/(\d+)/.exec(path)?.[1]) - 1];
    if (issue?.locked) throw new RunError('GitHub answered 403 to PATCH');
    if (path.includes('/git/trees/')) return { tree: files.map((file) => ({ type: 'blob', path: file })) };
    if (method === 'GET') return structuredClone(issues);
    if (path.endsWith('/comments')) return comments.push(body.body);
    if (issue && method === 'POST' && path.endsWith('/labels')) {
      labelPosts.push({ state: issue.state, labels: body.labels });
      assert.ok(Array.isArray(issue.labels) && Array.isArray(body.labels));
      issue.labels = [...new Set([...issue.labels, ...body.labels])];
      return issue.labels;
    }
    if (issue)
      return Object.assign(
        issue,
        body,
        body.state === 'closed' && { closed_at: new Date(at + 0.1 * HOUR).toISOString() },
      );
    issues.push({ number: issues.length + 1, state: 'open', ...body });
    return issues.at(-1);
  };
  /** One run at an hour, on the alerts of the day before it. */
  const visit = async (
    hour: number,
    records: Parameters<typeof sortAlerts>[0],
    more: Partial<IssueConfig> = {},
    registry = indexRegistry(['good', 'bad', 'ugly'].map((id) => row(id))),
    settled: string[] = [],
    sorting: Parameters<typeof sortAlerts>[2] = rules,
  ) => {
    at = hour * HOUR;
    const config = { tracker: 'org/t', labels: ['alert'], max_new: 9, max_files: 2, dry_run: false, ...more };
    const window = records.filter((record) => record.at > at - 24 * HOUR && record.at <= at);
    const { firings } = sortAlerts(window, registry, { ...sorting, now: at });
    const { steps, live: links } = await fileIssues(firings, config, {
      now: at,
      quiet: 24 * HOUR,
      settled: new Set(settled),
      call,
      runId: 'test',
      ...(units && { units }),
    });
    live.clear();
    for (const [key, link] of links) live.set(key, link);
    return steps.map(({ action, number }) => [action, number]);
  };
  return { issues, comments, labelPosts, live, visit };
}

function serviceRun(t: TestContext, ...rows: Json[]) {
  const folder = mkdtempSync(join(tmpdir(), 'sort-'));
  t.after(() => rmSync(folder, { recursive: true }));
  const now = Date.parse('2026-01-02T12:00:00Z');
  const config = {
    log: join(folder, 'log'),
    registry: join(folder, 'registry'),
    report: join(folder, 'report'),
    units: join(folder, 'units'),
    catalog: join(folder, 'catalog'),
    quiet_hours: 6,
    probe_origin: 'probe',
    max_gap_hours: 7,
    served_repos: ['served'],
  };
  mkdirSync(config.registry);
  for (const row of rows) writeFileSync(join(config.registry, `${row.component_id}.yaml`), JSON.stringify(row));
  const day = join(config.log, 'dt=2026-01-02');
  mkdirSync(day, { recursive: true });
  const time = new Date(now).toISOString();
  writeFileSync(
    join(day, 'probe'),
    JSON.stringify({ time, detail: { origin: 'probe', severity: 'info', severity_raw: 'info' } }),
  );
  const fail = (...names: string[]) => {
    const events = names.map((UNIT) => ({
      timestamp: now - HOUR,
      message: JSON.stringify({
        body: { UNIT, INVOCATION_ID: 'one', MESSAGE_ID: 'd9b373ed55a64feb8242e02dbe79a49c', MESSAGE: 'failed' },
      }),
    }));
    writeFileSync(config.units, JSON.stringify({ events }));
  };
  const items = () =>
    JSON.parse(readFileSync(config.report, 'utf8')).items.map((item: Json) => [
      item.component,
      item.condition,
      item.outcome,
    ]);
  return { config, folder, now, time, fail, items };
}

test('a failing service hides behind an alarm that is already red', async (t) => {
  const { config, folder, now, fail, items } = serviceRun(
    t,
    row('watcher', { alert_channel: 'cloudwatch:down' }),
    row('good'),
  );
  const alarms = join(folder, 'alarms');
  writeFileSync(
    alarms,
    JSON.stringify({
      MetricAlarms: [
        { AlarmName: 'down', StateValue: 'ALARM', StateTransitionedTimestamp: new Date(now - 8 * HOUR).toISOString() },
      ],
      AlarmHistoryItems: [],
    }),
  );
  fail('good.service');
  await run({ ...config, alarms }, now);
  assert.deepEqual(items(), [
    ['good', 'unit_failed', 'fix'],
    ['watcher', 'down', 'fix'],
  ]);
});

test('one failure opens two issues', async (t) => {
  const { config, folder, now, time, fail, items } = serviceRun(t, row('good'));
  const checks = join(folder, 'checks');
  mkdirSync(join(checks, 'probe'), { recursive: true });
  writeFileSync(
    join(checks, 'probe', 'latest.json'),
    JSON.stringify({ check_id: 'probe', component_id: 'good', status: 'error', ran_at: time }),
  );
  fail('good.service');
  const summary = await run({ ...config, checks }, now);
  assert.equal(summary.faults, 1);
  assert.deepEqual(items(), [['good', 'check_failed', 'fix']]);
});

test('a failure that a later run repaired opens an issue', async (t) => {
  const { config, folder, now, items } = serviceRun(t, row('mended'), row('still'), row('accepted'), row('later'));
  const checks = join(folder, 'checks');
  for (const [id, hours] of [
    ['mended', 0.5],
    ['still', 2],
    ['accepted', 0.5],
    ['later', -0.5],
  ] as const) {
    mkdirSync(join(checks, id), { recursive: true });
    const ran_at = new Date(now - hours * HOUR).toISOString();
    const result = id === 'accepted' ? { status: 'error', acknowledged_reason: 'known' } : { status: 'ok' };
    writeFileSync(join(checks, id, 'latest.json'), JSON.stringify({ check_id: id, ran_at, ...result }));
  }
  const failures = ['mended', 'still', 'accepted', 'later'].map((id, run) => ({
    timestamp: now - HOUR,
    message: JSON.stringify({
      body: { UNIT: `${id}.service`, INVOCATION_ID: run, MESSAGE_ID: 'd9b373ed55a64feb8242e02dbe79a49c', MESSAGE: 'x' },
    }),
  }));
  writeFileSync(config.units, JSON.stringify({ events: failures }));
  await run({ ...config, checks }, now);
  const open = JSON.parse(readFileSync(config.report, 'utf8')).items.filter((item: Json) => item.open);
  assert.deepEqual(open.map(({ component }: Json) => component).sort(), ['accepted', 'later', 'still']);
  assert.equal(items().length, 4);
});

/** The open faults of a service that failed at these hours and whose check had a good result at `worked`. */
async function openAfter(t: TestContext, hours: number[], worked: number) {
  const { config, folder, now } = serviceRun(t, row('good'));
  const at = (hour: number) => now + (hour - 24) * HOUR;
  const checks = join(folder, 'checks');
  mkdirSync(join(checks, 'good'), { recursive: true });
  writeFileSync(
    join(checks, 'good', 'latest.json'),
    JSON.stringify({ check_id: 'good', status: 'ok', ran_at: new Date(at(worked)).toISOString() }),
  );
  const events = hours.map((hour, run) => ({
    timestamp: at(hour),
    message: JSON.stringify({
      body: { UNIT: 'good.service', INVOCATION_ID: run, MESSAGE_ID: 'd9b373ed55a64feb8242e02dbe79a49c', MESSAGE: 'x' },
    }),
  }));
  writeFileSync(config.units, JSON.stringify({ events }));
  return (await run({ ...config, checks, quiet_hours: 24, max_gap_hours: 25 }, now)).open;
}

test('a service repaired yesterday gets an issue today', async (t) => {
  assert.equal(await openAfter(t, [1, 2, 3, 4], 14), 0);
});

test('a service that keeps failing looks repaired', async (t) => {
  assert.equal(await openAfter(t, [1, 8, 15, 21], 21 + 5 / 60), 1);
});

test('an issue stays open for a failure that a later run repaired', async () => {
  const { visit, comments, live } = tracker();
  const failure = { alert_class: 'unit_failed' };
  const log = [fired(HOUR, 'good', failure)];
  assert.deepEqual(await visit(1, log), [['filed', 1]]);
  log.push(fired(2 * HOUR, 'good', { ...failure, state: 'cleared' }));
  assert.deepEqual(await visit(3, log), [['closed', 1]]);
  assert.equal(live.size, 0);
  assert.deepEqual(comments, [
    "Closed: the service's own check was good again at 1970-01-01T02:00:00.000Z, after the failure.",
  ]);
  assert.deepEqual(await visit(3, log), []);
  log.push(fired(3.05 * HOUR, 'good', failure));
  assert.deepEqual(await visit(4, log), [['reopened', 1]]);
  assert.equal(live.size, 1);
  assert.deepEqual(await visit(4, log.slice(0, 2)), []); // An older recovery cannot settle the new failure.
  log.push(fired(5 * HOUR, 'good', { ...failure, state: 'cleared' }));
  assert.deepEqual(await visit(5, log), []);
});

test('a service that failed three times loses its issue', async () => {
  const { visit, issues } = tracker();
  const failure = { alert_class: 'unit_failed', failures: 3 };
  const log = [fired(HOUR, 'good', failure)];
  assert.deepEqual(await visit(1, log), [['filed', 1]]);
  const other = { alert_class: 'unit_failed', identity_key: 'job-2' };
  log.push(fired(HOUR, 'good', other), fired(2 * HOUR, 'good', { ...other, state: 'cleared' }));
  assert.deepEqual(await visit(3, log), []);
  assert.equal(issues[0]?.state, 'open');
});

test('a cleared alert hides a service failure while an open alert gets a duplicate', async (t) => {
  const { config, now, time, fail, items } = serviceRun(t, row('good'), row('bad'));
  const records = [fired(now, 'good'), fired(now, 'good', { state: 'cleared' }), fired(now, 'bad')];
  writeFileSync(
    join(config.log, 'dt=2026-01-02', 'alerts'),
    records.map(({ detail }) => JSON.stringify({ time, detail })).join('\n'),
  );
  fail('good.service', 'bad.service');
  await run(config, now);
  assert.deepEqual(
    items().filter(([, condition]: string[]) => condition === 'unit_failed'),
    [['good', 'unit_failed', 'fix']],
  );
});

test('a job of a shared template has no owner', async (t) => {
  const { config, now, fail, items } = serviceRun(t, row('backup'));
  fail('job@backup.service');
  await run(config, now);
  assert.deepEqual(items(), [['backup', 'unit_failed', 'fix']]);
});

test("an instance leaves its template's row", async (t) => {
  const { config, now, fail, items } = serviceRun(t, row('jobs', { origin: 'systemd:job@.service' }), row('backup'));
  fail('job@backup.service', 'absent.service');
  await run(config, now);
  assert.deepEqual(items(), [
    ['jobs', 'unit_failed', 'fix'],
    ['systemd_unit=absent.service', 'unit_failed', 'fix-alert'],
  ]);
  const event = JSON.parse(readFileSync(join(config.catalog, 'events.ndjson'), 'utf8').split('\n')[0] ?? '');
  assert.equal(event.source_id, `unit_failed:job@backup.service@${new Date(now - HOUR).toISOString()}`);
  assert.equal(event.severity, 'error');
});

test('a missing unit log stops the run', async (t) => {
  const { config, now, fail, items } = serviceRun(t, row('good'));
  const { visit } = tracker();
  const hour = now / HOUR;
  fail('good.service');
  const revisit = (later: number) => {
    const end = now + later * HOUR;
    return visit(hour + later, readUnits(config.units, end - 24 * HOUR, end).alerts);
  };
  assert.deepEqual(await revisit(0), [['filed', 1]]);
  assert.deepEqual(await revisit(1), []);
  rmSync(config.units);
  await run(config, now);
  assert.deepEqual(items(), [['unknown sender', 'unreadable unit log', 'fix-alert']]);
  assert.equal(Date.parse(JSON.parse(readFileSync(join(config.catalog, 'run.json'), 'utf8')).window_start), 0);
  assert.deepEqual(await revisit(25), [['held', 1]]);
  fail('good.service');
  assert.deepEqual(await revisit(26), [['closed', 1]]);
});

test('the issue quotes only the failed invocation of the service behind the timer', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'units-'));
  t.after(() => rmSync(folder, { recursive: true }));
  const path = join(folder, 'events.json');
  const service = { _SYSTEMD_UNIT: 'good.service', _SYSTEMD_INVOCATION_ID: 'run2' };
  const events = [
    { ...service, MESSAGE: 'old run', _SYSTEMD_INVOCATION_ID: 'run1' },
    { ...service, MESSAGE: 'other unit', _SYSTEMD_UNIT: 'bad.service' },
    { _SYSTEMD_UNIT: 'good.service', MESSAGE: 'unknown run' },
    { ...service, MESSAGE: 'gear stuck' },
    { UNIT: 'good.service', INVOCATION_ID: 'run2', MESSAGE_ID: 'd9b373ed55a64feb8242e02dbe79a49c', MESSAGE: 'stopped' },
    { ...service, MESSAGE: 'too late' },
  ].map((body, timestamp) => ({ timestamp, message: JSON.stringify({ body }) }));
  writeFileSync(path, JSON.stringify({ events }));
  const { issues, visit } = tracker(readUnits(path, 10, 20).log);
  await visit(1, [fired(0, 'good')], { labels: ['alert', 'ready'] });
  assert.deepEqual(issues[0]?.labels, ['alert', 'ready']);
  assert.match(
    String(issues[0]?.body),
    /## Alert text.*## Log of the failed run\n\n~~~text\n\| gear stuck\n\| stopped\n~~~/s,
  );
});

const issueLabels = { labels: ['alert', 'ready'], person_labels: ['review'] };

test('a check that broke waits for a person because its service log is empty', async () => {
  const { issues, visit } = tracker(() => undefined);
  const { alerts } = probeResult(HOUR)(0);
  await visit(1, alerts, issueLabels);
  assert.deepEqual(issues[0]?.labels, issueLabels.labels);
  assert.doesNotMatch(String(issues[0]?.body), /A person has to look/);
});

test('a finding starts a repair of the check that found it', async () => {
  const { issues, visit } = tracker(() => ['older failure']);
  const { alerts, settled } = probeResult(HOUR, 'attention')(0, 'disk_full');
  await visit(1, alerts, issueLabels, undefined, [...settled]);
  assert.deepEqual(issues[0]?.labels, ['alert', 'review']);
  assert.doesNotMatch(String(issues[0]?.body), /## Log|older failure/);
  assert.match(
    String(issues[0]?.body),
    /The check works\. Its text names what it found\. Repair that, in its own place, and not the check\./,
  );
});

test('a warning hides a broken check in the same issue', async () => {
  const { issues, visit } = tracker(() => undefined);
  const warning = fired(0, 'good', { alert_class: 'check_failed', severity: 'warning', severity_raw: 'warning' });
  await visit(1, [warning, ...probeResult(HOUR)(0).alerts], issueLabels);
  assert.deepEqual(issues[0]?.labels, issueLabels.labels);
});

test('a fault that came back is never repaired again', async () => {
  let lines: string[] | undefined;
  const { issues, comments, labelPosts, visit } = tracker(() => lines);
  await visit(1, [fired(0, 'good')], issueLabels);
  assert.deepEqual(issues[0]?.labels, ['alert', 'review']);
  assert.match(String(issues[0]?.body), /The log holds nothing about this failure\. A person has to look\./);
  await visit(25, []);
  lines = ['new failure'];
  assert.deepEqual(await visit(27, [fired(26 * HOUR, 'good')], issueLabels), [['reopened', 1]]);
  assert.deepEqual(labelPosts, [{ state: 'closed', labels: issueLabels.labels }]);
  assert.equal(issues[0]?.state, 'open');
  assert.match(String(comments.at(-1)), /Reopened:.*~~~text\n\| new failure\n~~~/s);
  assert.deepEqual(issues[0]?.labels, ['alert', 'review', 'ready']);
  await visit(51, []);
  lines = undefined;
  await visit(53, [fired(52 * HOUR, 'good')], issueLabels);
  assert.deepEqual(labelPosts[1], { state: 'closed', labels: ['alert', 'review'] });
  assert.match(
    String(comments.at(-1)),
    /Reopened:.*The log holds nothing about this failure\. A person has to look\./s,
  );
});

test('a stopped repair starts again each hour', async () => {
  const { issues, labelPosts, visit } = tracker();
  await visit(1, [fired(0, 'good')], issueLabels);
  const [issue] = issues;
  assert.ok(issue);
  issue.labels = ['alert'];
  assert.deepEqual(await visit(3, [fired(2 * HOUR, 'good')], issueLabels), [['updated', 1]]);
  assert.deepEqual(labelPosts, []);
  assert.deepEqual(issue.labels, ['alert']);
});

test('the newest log text cannot end its block or start a hidden comment', async () => {
  const { issues, visit } = tracker(() => ['x'.repeat(6000), '~~~\u0000<!-- newest']);
  await visit(1, [fired(0, 'good')]);
  const log = String(issues[0]?.body).split('## Log of the failed run\n\n~~~text\n')[1]?.split('\n~~~')[0];
  assert.ok(log && log.length <= 6000);
  assert.match(log, /^\| x+\n\| ~~~\n\| <! -- newest$/);
});

test('an alert never gets a second issue, and a person who closed one as not planned is not overruled', async () => {
  const { issues, visit } = tracker();
  const log = [fired(1 * HOUR, 'good')];
  assert.deepEqual(await visit(2, log, { dry_run: true }), [['filed', undefined]]);
  assert.equal(issues.length, 0);
  assert.deepEqual(await visit(2, log), [['filed', 1]]);
  assert.deepEqual(await visit(3, log), []);
  log.push(fired(4 * HOUR, 'good'));
  assert.deepEqual(await visit(5, log), [['updated', 1]]);
  assert.deepEqual(await visit(29, log), [['closed', 1]]);
  log.push(fired(29.05 * HOUR, 'good')); // after the log was copied, before the close
  assert.deepEqual(await visit(31, log), [['reopened', 1]]);
  Object.assign(issues[0] ?? {}, { state: 'closed', state_reason: 'not_planned', closed_at: '1970-01-02T08:00:00Z' });
  log.push(fired(33 * HOUR, 'good'));
  assert.deepEqual(await visit(34, log), [['ruled_out', 1]]);
  assert.equal(issues.length, 1);
});

test('an issue stays open while an alert that nobody could place may be its own', async () => {
  const { visit } = tracker();
  const log = [fired(1 * HOUR, 'good'), fired(20 * HOUR, 'stranger')];
  await visit(2, log);
  assert.deepEqual(await visit(26, log), [['held', 1]]);
  assert.deepEqual(await visit(45, log), [['closed', 1]]);
});

test('a check result that went missing never closes the issue that it raised', async () => {
  const { visit } = tracker();
  const failed = (at: number, check: string) =>
    fired(at * HOUR, 'good', { alert_class: 'check_failed', identity_key: check });
  const settle = (hour: number, ...settled: string[]) => visit(hour, [], {}, undefined, settled);
  assert.deepEqual(await visit(2, [failed(1, 'disk')]), [['filed', 1]]);
  assert.deepEqual(await visit(3, [failed(0.5, 'memory')]), [['updated', 1]]); // an older second failure
  assert.deepEqual(await settle(24.7, 'disk', 'memory'), []); // quiet counts from the newest one
  assert.deepEqual(await settle(30, 'other'), [['held', 1]]);
  assert.deepEqual(await settle(31, 'disk'), [['held', 1]]);
  assert.deepEqual(await settle(32, 'disk', 'memory'), [['closed', 1]]);
});

test('an alert with a known wait is not filed until its date, and its open issue is left as is', async () => {
  const { issues, visit } = tracker();
  const wait = { alerts: [{ wait_until: '1970-01-02', reason: 'old rows age out of the window' }] };
  const waiting = indexRegistry([row('good', wait), row('bad', wait)]);
  const log = [fired(1 * HOUR, 'good')];
  assert.deepEqual(await visit(2, log), [['filed', 1]]); // filed before the wait was written
  const body = issues[0]?.body;
  log.push(fired(3 * HOUR, 'good'), fired(3 * HOUR, 'bad'), fired(46 * HOUR, 'good'), fired(46 * HOUR, 'bad'));
  assert.deepEqual(await visit(4, log, {}, waiting), []);
  assert.deepEqual(await visit(47, log, {}, waiting), []);
  assert.equal(issues[0]?.body, body);
  assert.equal(issues[0]?.state, 'open');
  const [firing] = sortAlerts(log, waiting, { ...rules, now: 47 * HOUR }).firings;
  assert.equal(firing?.outcome, 'waiting');
  assert.match(String(firing?.reason), /1970-01-02.*old rows age out of the window/);
  log.push(fired(48.5 * HOUR, 'good'), fired(48.5 * HOUR, 'bad'));
  assert.deepEqual(await visit(49, log, {}, waiting), [
    ['updated', 1],
    ['filed', 2],
  ]);
});

test('a wait more than 30 days ahead is refused, not a mute', () => {
  const outcome = (wait: Json) =>
    sortAlerts([fired(0, 'good')], indexRegistry([row('good', { alerts: [wait] })]), rules).firings.map((f) => [
      f.outcome,
      f.reason.includes('refused'),
    ]);
  const reason = 'a backfill ends';
  assert.deepEqual(outcome({ wait_until: '1970-01-30', reason }), [['waiting', false]]); // ends 30 days on
  assert.deepEqual(outcome({ wait_until: '1970-01-31', reason }), [['person', true]]);
  assert.deepEqual(outcome({ wait_until: '1970-01-30' }), [['person', true]]);
  assert.deepEqual(outcome({ wait_until: '1970-02-30', reason }), [['person', true]]);
  assert.deepEqual(outcome({ wait_until: 'soon', reason, goes_to: 'incident' }), [['person', true]]);
});

test('a failing timer and its own failing check make one issue', async () => {
  const { issues, visit } = tracker();
  const watched = { ...rules, watchers: { 'box.service': /^timer job failing: (\S+)/ } };
  const registry = indexRegistry([row('box'), row('job'), row('lone')]);
  const timer = (hour: number, name: string) =>
    fired(hour * HOUR, 'box', {
      alert_class: 'box_health',
      identity_key: name,
      body: `timer job failing: ${name}.timer`,
    });
  const check = fired(1 * HOUR, 'job', { alert_class: 'check_failed', identity_key: 'job-check' });
  const log = [timer(1, 'job'), check, timer(1, 'lone')];
  assert.deepEqual(await visit(2, log, {}, registry, [], watched), [
    ['filed', 1],
    ['filed', 2],
  ]);
  assert.deepEqual(
    issues.map((issue) => issue.title),
    ['Alert: job: check_failed', 'Alert: lone: box_health'],
  );
  const [item] = summarize(sortAlerts(log, registry, watched).firings);
  assert.deepEqual(
    item?.alerts.map((a) => [a.instance, a.folded_from]),
    [
      ['job', 'box_health'],
      ['job-check', undefined],
    ],
  );
  // The folded timer is no check: the check's good result alone closes the issue.
  assert.deepEqual(await visit(26, [], {}, registry, ['job-check'], watched), [
    ['closed', 1],
    ['closed', 2],
  ]);
});

const failedCheck = (hour: number, more: Json = {}) =>
  fired(hour * HOUR, 'good', { alert_class: 'check_failed', identity_key: 'good', ...more });
const alarm = (hour: number, more: Json = {}) => fired(hour * HOUR, 'good', { alert_class: 'alarm', ...more });

test('one failed run opens two issues', async () => {
  const { issues, visit } = tracker();
  const log = [failedCheck(1), alarm(1)];
  // A fault that got no issue holds nothing back.
  assert.deepEqual(await visit(2, log, { max_new: 0 }), [
    ['capped', undefined],
    ['capped', undefined],
  ]);
  assert.deepEqual(await visit(2, log, { dry_run: true }), [
    ['filed', undefined],
    ['held', undefined],
  ]);
  assert.deepEqual(await visit(2, log), [
    ['filed', 1],
    ['held', 1],
  ]);
  // The open issue also covers a worse fault, which is handled before its own.
  assert.deepEqual(await visit(3, [failedCheck(1), alarm(2, { severity: 'critical' })]), [['held', 1]]);
  assert.equal(issues.length, 1);
});

test('a fault is held back by an issue whose update failed', async () => {
  for (const severity of ['error', 'critical']) {
    const { issues, visit } = tracker();
    await visit(2, [failedCheck(1)]);
    Object.assign(issues[0] ?? {}, { locked: true });
    assert.deepEqual(await visit(4, [failedCheck(3), alarm(3, { severity })]), [
      ['failed', undefined],
      ['filed', 2],
    ]);
  }
});

test('a dry run reports a fault that an open issue covers as undelivered', async () => {
  const { issues, live, visit } = tracker();
  const log = [failedCheck(1), alarm(1)];
  await visit(2, [failedCheck(1)]);
  assert.deepEqual(await visit(2, log, { dry_run: true }), [['held', 1]]);
  assert.deepEqual([...live.values()], Array(2).fill('https://github.com/org/t/issues/1'));
  // An issue that it would only reopen is still closed.
  Object.assign(issues[0] ?? {}, { state: 'closed', closed_at: new Date(HOUR / 2).toISOString() });
  assert.deepEqual(await visit(2, log, { dry_run: true }), [
    ['reopened', 1],
    ['held', 1],
  ]);
  assert.equal(live.size, 0);
});

test('a closed first issue hides the second fault', async () => {
  const { issues, visit } = tracker();
  await visit(2, [failedCheck(1), alarm(1)]);
  // The first issue is still open, but its fault is gone.
  assert.deepEqual(await visit(3, [alarm(2)]), [['filed', 2]]);
  for (const issue of issues) Object.assign(issue, { state: 'closed', closed_at: new Date(4 * HOUR).toISOString() });
  assert.deepEqual(await visit(6, [alarm(5), failedCheck(5)]), [
    ['reopened', 2],
    ['held', 2],
  ]);
});

test('two alarms without a service share one issue', async () => {
  const { visit } = tracker();
  const runtime = { component_id: 'good' };
  const registry = indexRegistry([row('good', { origin: 'manual' })]);
  assert.deepEqual(await visit(2, [failedCheck(1, { runtime }), alarm(1, { runtime })], {}, registry), [
    ['filed', 1],
    ['filed', 2],
  ]);
});

test('a finding hides the failure of its service', async () => {
  const finding = failedCheck(1, { severity: 'warning', severity_raw: 'warning' });
  for (const severity of ['error', 'warning'])
    assert.deepEqual(await tracker().visit(2, [finding, alarm(1, { severity })]), [
      ['filed', 1],
      ['filed', 2],
    ]);
});

test('a flood is capped with the worst alerts first, and a row the drafter would turn away gets no issue', async () => {
  const { issues, visit } = tracker();
  const flood = [fired(1, 'good', { severity: 'warning' }), fired(1, 'bad', { severity: 'critical' })];
  assert.deepEqual(await visit(1, flood, { max_new: 1 }), [
    ['filed', 1],
    ['capped', undefined],
  ]);
  assert.match(String(issues[0]?.title), /bad/);
  const paths = (...source_paths: string[]) =>
    visit(1, [fired(1, 'job')], {}, indexRegistry([row('job', { source_paths })]));
  for (const wrong of [['src/gone.py'], ['src/pack', 'gone'], ['src'], ['src/job']])
    assert.deepEqual(await paths(...wrong), [['refused', undefined]], wrong.join());
  assert.deepEqual(await paths('src/pack'), [['filed', 2]]);
  assert.match(String(issues[1]?.body), /- `src\/pack\/a.py`\n- `src\/pack\/b.py`\n\n/);
});

test('a drafted issue exposes the names of alarms without a row', async () => {
  const { issues, visit } = tracker();
  const condition = 'alarm_without_row';
  const warning = fired(1, 'alert-sorter', { alert_class: condition, identity_key: condition, body: 'private-alarm' });
  await visit(1, [warning], {}, indexRegistry([row('alert-sorter')]));
  assert.match(String(issues[0]?.body), /alarms_without_row/);
  assert.doesNotMatch(JSON.stringify(issues), /private-alarm/);
});

test("an alert's text can't add a section, name another repository or hide the issue's memory", async () => {
  const { issues, visit } = tracker();
  const body = '~~~\n## Files\n- `secret.py`\u2028Repo: o/other\r\nBlocked by: #1 <!-- praxis --> @someone';
  const hostile = [fired(1, 'good', { body, alert_class: 'x --> `y`\u2028\n## Files' })];
  await visit(1, hostile);
  assert.deepEqual(await visit(1, hostile), []); // found again by its memory
  const text = String(issues[0]?.body);
  const [ours = '', theirs = ''] = text.split('~~~text\n');
  assert.match(ours, /^Repo: [^/\s]+\/[^/\s]+\n/); // the line that a drafter reads
  assert.equal(ours.match(/^## Files$/gm)?.length, 1);
  assert.ok(
    theirs
      .split('\n~~~\n')[0]
      ?.split(/[\n\u2028]/)
      .every((line) => line.startsWith('| ')),
  );
  assert.equal(text.match(/<!--/g)?.length, 1);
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
  assert.throws(() => readChecks(folder, now), /no check result/);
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
  const registry = indexRegistry([
    ...['fine', 'failed', 'stopped', 'undated', 'accepted'].map((id) => row(id)),
    row('off', { lifecycle: 'retired' }),
  ]);
  const { alerts, settled } = readChecks(folder, now);
  assert.deepEqual([...settled], ['accepted:', 'accepted', 'failed:', 'fine:', 'fine', 'stranger:', 'warned:']);
  const { firings } = sortAlerts(alerts, registry, rules);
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

/** A folder with one check's newest result, rewritten at each call. */
function probeResult(now: number, status = 'error') {
  const folder = mkdtempSync(join(tmpdir(), 'alert-sorter-probe-'));
  mkdirSync(join(folder, 'probe'));
  return (ranAt: number, ...conditions: string[]) => {
    const findings = conditions.map((condition, i) => ({ key: `model-${i}`, detail: condition, condition }));
    const result = { check_id: 'probe', component_id: 'good', status, cadence_minutes: 60, findings };
    writeFileSync(
      join(folder, 'probe', 'latest.json'),
      JSON.stringify({ ...result, ran_at: new Date(ranAt).toISOString() }),
    );
    return readChecks(folder, now);
  };
}

test('a code fault and a credit limit in one check go to different outcomes', () => {
  const { alerts } = probeResult(2 * HOUR)(1 * HOUR, 'agent_failed', 'unfunded', 'rate_limited', 'unfunded');
  const registry = indexRegistry([
    row('good', { alerts: [{ name: 'unfunded', goes_to: 'person', action: 'Add credit.' }] }),
  ]);
  const { firings } = sortAlerts(alerts, registry, rules);
  assert.deepEqual(
    firings.map((f) => [f.instance, f.condition, f.outcome, f.message]),
    [
      ['probe:agent_failed', 'agent_failed', 'fix', '\nmodel-0: agent_failed'],
      ['probe:unfunded', 'unfunded', 'person', '\nmodel-1: unfunded\nmodel-3: unfunded'],
      ['probe:rate_limited', 'rate_limited', 'fix', '\nmodel-2: rate_limited'],
    ],
  );
});

test("a condition's issue closes when that condition is gone while the check still fails for another", async () => {
  const { visit } = tracker();
  const registry = indexRegistry([row('good', { origin: 'manual' })]); // a service would share one issue
  const run = async (hour: number, ranAt: number, ...conditions: string[]) => {
    const { alerts, settled } = probeResult(hour * HOUR)(ranAt * HOUR, ...conditions);
    return visit(hour, alerts, {}, registry, [...settled]);
  };
  assert.deepEqual(await run(2, 1, 'agent_failed', 'rate_limited'), [
    ['filed', 1],
    ['filed', 2],
  ]);
  // The check stopped: a condition that it can't report is not gone.
  assert.deepEqual(await run(28, 3, 'agent_failed', 'rate_limited'), [
    ['filed', 3],
    ['held', 1],
    ['held', 2],
  ]);
  assert.deepEqual(await run(29, 28.5, 'agent_failed', 'rate_limited'), [
    ['updated', 1],
    ['updated', 2],
  ]);
  assert.deepEqual(await run(54, 53.5, 'rate_limited'), [
    ['updated', 2],
    ['closed', 1],
    ['closed', 3], // the check runs again, though it still fails
  ]);
});

const incidentList = (generated: number, rows: Json[]) =>
  JSON.stringify({ generated_utc: new Date(generated).toISOString(), rows });
const incident = (id: string, sev: string, more: Json = {}) => ({
  id,
  sev,
  state: 'open',
  summary: 'job failed twice',
  url: `https://example.org/issues/${id}`,
  age_days: 1,
  age_limit_days: 14,
  ...more,
});

test('an incident list that is stale, torn or missing is reported, never read as no incidents', () => {
  const folder = mkdtempSync(join(tmpdir(), 'alert-sorter-incidents-'));
  const now = 100 * HOUR;
  const outcomes = (content?: string) => {
    const path = join(folder, 'incidents.json');
    if (content === undefined) rmSync(path, { force: true });
    else writeFileSync(path, content);
    const { alerts } = readIncidents(path, now, 7 * HOUR);
    const registry = new Map([...indexRegistry([row('good')]), INCIDENT_ROW]);
    return sortAlerts(alerts, registry, rules).firings.map((f) => [f.condition, f.outcome]);
  };
  assert.deepEqual(outcomes(incidentList(now - 8 * HOUR, [])), [['stale incident records', 'fix-alert']]);
  assert.deepEqual(outcomes('{"generated_utc":'), [['unreadable incident records', 'fix-alert']]);
  assert.deepEqual(outcomes(incidentList(now, [{ sev: 'SEV1' }])), [['unreadable incident records', 'fix-alert']]);
  assert.deepEqual(outcomes(), [['unreadable incident records', 'fix-alert']]);
  assert.deepEqual(outcomes(incidentList(now - 6 * HOUR, [])), []);
});

test('an open incident goes to the incident process and never gets a drafted issue', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'alert-sorter-incidents-'));
  const path = join(folder, 'incidents.json');
  const rows = [
    incident('example-I1', 'SEV2', { age_days: 15 }),
    incident('example-I2', 'SEV4', { state: 'closed' }),
    incident('example-I3', 'SEV9'),
  ];
  writeFileSync(path, incidentList(HOUR, rows));
  const { alerts, open } = readIncidents(path, HOUR, 7 * HOUR);
  assert.equal(open, 2);
  const registry = new Map([...indexRegistry([row('good')]), INCIDENT_ROW]);
  const { firings } = sortAlerts(alerts, registry, rules);
  assert.deepEqual(
    firings.map((f) => [f.instance, f.outcome, f.severity]),
    [
      ['example-I1', 'incident', 'critical'],
      ['example-I3', 'fix-alert', ''],
    ],
  );
  assert.equal(
    firings[0]?.message,
    'SEV2: job failed twice\nopen 15 days, past its limit of 14\nhttps://example.org/issues/example-I1',
  );
  assert.deepEqual(await tracker().visit(1, alerts, {}, registry), []);
});

test('a send in the settings is refused because only the registry file is published', (t) => {
  const { config } = serviceRun(t);
  const settings = (alert: Json) => JSON.stringify({ ...config, rows: { job: { alerts: [{ name: 'late' }, alert] } } });
  parseConfig(settings({ name: 'failed' }));
  for (const send of ['page', '', null, false, {}, []])
    assert.throws(() => parseConfig(settings({ name: 'failed', send })), /send.*registry file.*published/);
});

test('a run fails without proof that the log was written, on a refused issue or a misspelled setting, and never reports ok', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'alert-sorter-'));
  const now = Date.parse('2026-01-02T01:00:00Z');
  const log = join(folder, 'log');
  mkdirSync(join(log, 'dt=2026-01-01'), { recursive: true });
  const { detail } = fired(0, 'good');
  const line = (extra: Json) => JSON.stringify({ time: '2026-01-01T23:00:00Z', detail: extra });
  const probe = line({ origin: 'probe', severity: 'info', severity_raw: 'info' });
  const input = join(log, 'dt=2026-01-01', 'a');
  writeFileSync(input, `${probe}${line(detail)}{"time":`);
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

  writeFileSync(join(folder, 'incidents.json'), incidentList(now, [incident('example-I1', 'SEV3')]));
  const withIncidents = await run(
    parseConfig(JSON.stringify({ ...settings, incidents: join(folder, 'incidents.json') })),
    now,
  );
  assert.deepEqual([withIncidents.incident_records, withIncidents.incident], [1, 1]);
  assert.equal('incident_records' in summary, false);
  assert.equal('alarms_without_row' in summary, false);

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

  const issues = { tracker: 'org/tracker', labels: ['alert'], max_new: 5, max_files: 5, dry_run: false };
  assert.throws(() => parseConfig(JSON.stringify({ ...settings, issues: { ...issues, dry_run: 'yes' } })), /dry_run/);
  const server = createServer((request, response) => {
    const status = request.method === 'POST' ? 403 : 200;
    const tree = { tree: [{ type: 'blob', path: 'src/job.py' }] };
    response.writeHead(status).end(JSON.stringify(request.url?.includes('/git/trees/') ? tree : []));
  }).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise((resolve) => server.once('listening', resolve));
  Object.assign(process.env, {
    GITHUB_API_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    GITHUB_TOKEN: 'test',
  });
  const units = join(folder, 'events.json');
  writeFileSync(units, JSON.stringify({ events: [] }));
  const dry = { ...issues, person_labels: ['review'], dry_run: true };
  writeFileSync(input, probe + line(detail));
  const scheduled = parseConfig(JSON.stringify({ ...settings, units, issues: dry }));
  const missing = await run(scheduled, now);
  assert.equal(missing.outcome, 'ok');
  assert.equal(missing.log_missing, 1);
  assert.equal(JSON.parse(readFileSync(settings.report, 'utf8')).steps[0].log, 'missing');
  assert.equal('log_missing' in summary, false);
  const refused = await run({ ...config, issues }, now);
  assert.deepEqual([refused.outcome, refused.issues], ['failed', { failed: 1 }]);

  await t.test('a file-selection refusal reports a successful scheduled run', async () => {
    const catalog = join(folder, 'catalog');
    const cutoff = () => Date.parse(JSON.parse(readFileSync(join(catalog, 'run.json'), 'utf8')).window_start);
    writeFileSync(join(settings.registry, 'good.yaml'), JSON.stringify(row('good', { source_paths: ['src/gone.py'] })));
    const result = await run({ ...scheduled, catalog }, now);
    assert.deepEqual([result.outcome, result.issues], ['failed', { refused: 1 }]);
    const [step] = JSON.parse(readFileSync(settings.report, 'utf8')).steps;
    assert.equal(step.action, 'refused');
    assert.match(step.reason, /names no file/);
    assert.equal(cutoff(), now - settings.quiet_hours * HOUR);
    rmSync(units);
    await run({ ...scheduled, catalog }, now);
    assert.equal(cutoff(), 0);
  });

  writeFileSync(join(folder, 'registry', 'bad.yaml'), 'a: private: words');
  await assert.rejects(run(config, now), { message: 'registry file bad.yaml is not a readable YAML mapping' });
});

test('one component has one name: a sender that spells it with - or _, a whole key, its unit or its alarm finds its row', () => {
  const registry = indexRegistry([
    row('praxis', {
      origin: 'systemd:praxis.service',
      alerts: [{ name: 'praxis-heartbeat-missing', goes_to: 'incident' }],
    }),
    row('praxis_deploy', { origin: 'systemd:praxis-deploy.timer' }),
    row('old', { origin: 'systemd:old-run.service', lifecycle: 'retired' }),
    row('watchdog', { lifecycle: 'disabled' }),
    row('queue_health', { alias_ids: ['watchdog'], lifecycle: 'retired' }),
  ]);
  const named = (runtime: Json) =>
    sortAlerts([fired(0, 'x', { runtime })], registry, rules).firings.map((f) => f.component);
  assert.deepEqual(named({ component_id: 'praxis-deploy' }), ['praxis_deploy']);
  assert.deepEqual(named({ component_id: 'component_id=praxis' }), ['praxis']);
  assert.deepEqual(named({ systemd_unit: 'praxis_deploy.service' }), ['praxis_deploy']);
  assert.deepEqual(named({ cloudwatch_alarm: 'praxis-heartbeat-missing' }), ['praxis']);
  // A check named for a retired row's unit is that row: no fault.
  assert.deepEqual(named({ component_id: 'old_run' }), []);
  // Two rows that are both retired answer for one retired component, not for an ambiguous one.
  assert.deepEqual(named({ component_id: 'watchdog' }), []);
  // Each of them closes the episodes stored under its own id, whichever row comes first.
  const closed = sortAlerts([fired(0, 'x', { runtime: { component_id: 'watchdog' } })], registry, rules)
    .observed.filter((seen) => seen.retired)
    .map((seen) => seen.component);
  assert.ok(
    ['watchdog', 'queue_health'].every((id) => closed.includes(id)),
    String(closed),
  );
  const { firings, unmatched } = sortAlerts(
    [fired(0, 'x', { runtime: { component_id: 'praxis_cutover' } })],
    registry,
    rules,
  );
  assert.deepEqual(
    firings.map((f) => [f.component, f.outcome]),
    [['component_id=praxis_cutover', 'fix-alert']],
  );
  assert.equal(unmatched, 1);
});

test('an alert that no rule routes is unrouted, and goes to a person only when its row says so', () => {
  const registry = indexRegistry([
    row('decided', { owning_repo: 'other', alerts: [{ goes_to: 'person', action: 'Decide.' }] }),
    row('unruled', { owning_repo: 'other' }),
  ]);
  const { firings } = sortAlerts([fired(0, 'decided'), fired(0, 'unruled')], registry, rules);
  assert.deepEqual(
    firings.map((f) => [f.component, f.outcome]),
    [
      ['decided', 'person'],
      ['unruled', 'unrouted'],
    ],
  );
  assert.deepEqual(
    summarize(firings).map((c) => c.outcome),
    ['person', 'unrouted'],
  );
});
