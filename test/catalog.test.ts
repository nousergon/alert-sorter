import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readAlarms } from '../src/alarms.ts';
import {
  type ClearRow,
  clearRows,
  type EventRow,
  eventRows,
  type FaultRow,
  faultRows,
  tagged,
  undelivered,
  writeCatalog,
} from '../src/catalog.ts';
import { readChecks } from '../src/checks.ts';
import { readCrucible } from '../src/crucible.ts';
import { INCIDENT_ROW, readIncidents } from '../src/incidents.ts';
import { type Json, readRecords, readWindow } from '../src/log.ts';
import { parseConfig, run } from '../src/main.ts';
import { indexRegistry, readRegistry, rowsOf, unreached } from '../src/registry.ts';
import { sortAlerts } from '../src/sort.ts';

const HOUR = 3600_000;
const NOW = Date.parse('2026-01-02T00:00:00Z');
const FROM = NOW - 24 * HOUR;
const iso = (at: number) => new Date(at).toISOString();
const folder = () => mkdtempSync(join(tmpdir(), 'catalog-'));
const row = (id: string, more = {}) => ({
  component_id: id,
  owning_repo: 'served',
  origin: `systemd:${id}.timer`,
  source_paths: ['src/job.py'],
  check: 'pytest',
  ...more,
});
const rules = { servedRepos: ['served'], now: NOW };

function alarmFile(content: unknown): string {
  const path = join(folder(), 'alarms.json');
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
  return path;
}
const change = (name: string, at: number, stateValue: string) => ({
  AlarmName: name,
  HistoryItemType: 'StateUpdate',
  Timestamp: iso(at),
  HistoryData: JSON.stringify({ newState: { stateValue, stateReason: 'Threshold crossed' } }),
});

test("a cloud alarm reaches its component's fault, its clear ends it, one still firing from before the window stays open, and an empty copy fails", () => {
  const path = alarmFile({
    MetricAlarms: [
      { AlarmName: 'deploy-missing', StateValue: 'OK' },
      { AlarmName: 'disk-high', StateValue: 'ALARM', StateTransitionedTimestamp: iso(FROM - 48 * HOUR) },
    ],
    CompositeAlarms: [],
    AlarmHistoryItems: [
      change('deploy-missing', NOW - 5 * HOUR, 'ALARM'),
      {
        AlarmName: 'deploy-missing',
        HistoryItemType: 'Action',
        Timestamp: iso(NOW - 5 * HOUR + 1000),
        HistorySummary: 'Successfully executed action arn',
      },
      change('deploy-missing', NOW - 2 * HOUR, 'OK'),
      change('deploy-missing', FROM - HOUR, 'ALARM'),
    ],
  });
  const registry = indexRegistry([row('deploy', { alert_channel: 'cloudwatch-alarm:deploy-missing' })]);
  const read = readAlarms(path, FROM, NOW);
  const { firings, observed } = sortAlerts(read, registry, rules);
  assert.deepEqual(
    firings.map((f) => [f.component, f.condition, f.outcome, f.clearedAt === undefined]),
    [
      ['deploy', 'deploy-missing', 'fix', false],
      ['cloudwatch_alarm=disk-high', 'disk-high', 'fix-alert', true],
    ],
  );
  const events = eventRows(observed);
  assert.deepEqual(
    events.map((e) => [e.source_id, e.seen_at, e.sent_to]),
    [
      [`deploy-missing@${iso(NOW - 5 * HOUR)}`, iso(NOW - 5 * HOUR), { sns: true }],
      [`deploy-missing@${iso(NOW - 2 * HOUR)}`, iso(NOW - 2 * HOUR), { sns: null }],
      [`disk-high@${iso(FROM - 48 * HOUR)}`, iso(FROM - 48 * HOUR), { sns: null }],
    ],
  );
  for (const empty of [{ MetricAlarms: [], AlarmHistoryItems: [] }, { MetricAlarms: [{ AlarmName: 'a' }] }, '{"Metric'])
    assert.throws(() => readAlarms(alarmFile(empty), FROM, NOW), /alarm/);
});

test('a Crucible record last seen before the window is quiet, a deliberate exercise is no fault, and an empty copy fails', () => {
  const dir = folder();
  mkdirSync(join(dir, '2026-01-01'));
  const record = (name: string, more = {}) =>
    writeFileSync(
      join(dir, '2026-01-01', name),
      JSON.stringify({
        alert_id: name,
        condition: 'failure',
        incident_key: name,
        members: [{ job: 'evaluator' }],
        synthetic: false,
        sent: true,
        destination: 'pages',
        last_observed_utc: iso(NOW - HOUR),
        rendered: 'evaluator failed',
        ...more,
      }),
    );
  record('open.json');
  record('old.json', { last_observed_utc: iso(FROM - HOUR) });
  record('drill.json', { synthetic: true });
  const { firings, observed } = sortAlerts(
    readCrucible(dir, FROM, NOW),
    indexRegistry([row('evaluator', { origin: 'crucible' })]),
    rules,
  );
  assert.deepEqual(
    firings.map((f) => [f.component, f.condition, f.instance]),
    [['evaluator', 'crucible failure', 'open.json']],
  );
  assert.deepEqual(
    eventRows(observed).map((e) => [e.source_id, e.fault, e.sent_to]),
    [
      ['drill.json', null, { pages: true }],
      ['open.json', 'crucible failure', { pages: true }],
    ],
  );
  assert.throws(() => readCrucible(folder(), FROM, NOW), /no alert record/);
});

test('a record read twice is stored once, even without an id, and keeps the channels it was sent to', () => {
  const line = (id: string, body: string) =>
    JSON.stringify({
      ...(id && { id }),
      time: iso(NOW - HOUR),
      detail: {
        runtime: { systemd_unit: 'job.service' },
        alert_class: 'job_failed',
        identity_key: 'job',
        severity: 'error',
        severity_raw: 'error',
        body,
        channels: { telegram: true, sns: null },
      },
    });
  const copy = [line('e-1', 'failed'), line('', 'failed again'), line('', 'failed again'), line('e-1', 'failed')];
  const { records } = readRecords(copy.join('\n'));
  const twice = [...tagged('alert log', records), ...tagged('alert log', readRecords(copy.join('\n')).records)];
  const events = eventRows(sortAlerts(twice, indexRegistry([row('job')]), rules).observed);
  assert.equal(events.length, 2);
  assert.deepEqual(events[0], {
    source: 'alert log',
    source_id: 'e-1',
    seen_at: iso(NOW - HOUR),
    component: 'job',
    condition: 'job_failed',
    severity: 'error',
    text: 'failed',
    run_id: null,
    link: null,
    sent_to: { telegram: true, sns: null },
    fault: 'job_failed',
  });
  assert.match(events[1]?.source_id ?? '', /^[0-9a-f]{32}$/);
});

test('an open fault with no live destination is counted as undelivered, and a dry run delivers nothing', () => {
  const registry = indexRegistry([
    row('fixable'),
    row('asks', { owning_repo: 'other' }),
    row('waits', { alerts: [{ wait_until: '2026-01-10', reason: 'ages out' }] }),
    row('broken', { alerts: [{ goes_to: 'incident', action: 'Follow it.' }] }),
  ]);
  const fired = (unit: string, at = NOW - HOUR) => ({
    at,
    detail: {
      runtime: { systemd_unit: `${unit}.service` },
      alert_class: 'job_failed',
      identity_key: unit,
      severity: 'error',
      severity_raw: 'error',
    },
    ...(unit === 'broken' && { seen: { source: 'incidents', id: 'INC-1:open', link: 'https://example.org/INC-1' } }),
  });
  const { observed } = sortAlerts(
    ['fixable', 'asks', 'waits', 'broken'].map((unit) => fired(unit)),
    registry,
    rules,
  );
  const issue = new Map([[JSON.stringify(['fixable', 'job_failed']), 'https://example.org/issues/1']]);
  const faults = faultRows(observed, issue);
  assert.deepEqual(
    faults.map((f) => [f.component, f.treatment, f.work_link, f.wait_until]),
    [
      ['fixable', 'fix', 'https://example.org/issues/1', null],
      ['asks', 'unrouted', null, null],
      ['waits', 'waiting', null, '2026-01-10'],
      ['broken', 'incident', 'https://example.org/INC-1', null],
    ],
  );
  assert.equal(undelivered(faults), 1);
  assert.equal(undelivered(faultRows(observed, new Map())), 2);
});

test('a frozen row takes its known wait and its other names from the configuration, and goes to a person, not unrouted, when the wait ends', () => {
  const dir = folder();
  writeFileSync(join(dir, 'old.yaml'), JSON.stringify(row('old', { owning_repo: 'frozen' })));
  const extra = {
    old: { alerts: [{ wait_until: '2026-01-10', reason: 'ends with its repository' }], alias_ids: ['old-alarm'] },
    gone: { alerts: [{ goes_to: 'person' }] },
  };
  const { registry, unused } = readRegistry(dir, extra);
  assert.deepEqual(unused, ['gone']);
  assert.equal(rowsOf(registry, 'cloudwatch_alarm=old-alarm')[0]?.id, 'old'); // a name the sender uses
  const fired = {
    at: NOW - HOUR,
    detail: {
      runtime: { systemd_unit: 'old.service' },
      alert_class: 'job_failed',
      identity_key: 'old',
      severity: 'error',
      severity_raw: 'error',
    },
  };
  const outcome = (now: number) =>
    sortAlerts([{ ...fired, at: now - HOUR }], registry, { ...rules, now }).firings[0]?.outcome;
  assert.equal(outcome(NOW), 'waiting');
  assert.equal(outcome(Date.parse('2026-01-11T01:00:00Z')), 'person');
  const later = Date.parse('2026-01-11T01:00:00Z');
  const ended = sortAlerts([{ ...fired, at: later - HOUR }], registry, { ...rules, now: later }).firings[0];
  assert.equal(ended?.waitUntil, '2026-01-10'); // the run line lists it in ended_waits, which the caller fails on
});

test('an incident kept from every channel, or any alert made silent, is reported as reaching nobody', () => {
  const registry = indexRegistry([
    row('quiet', {
      alerts: [
        { name: 'intake', goes_to: 'incident', action: 'x', send: 'stored' },
        { name: 'noisy', send: 'silent' },
        { name: 'slow', goes_to: 'person', action: 'x', send: 'stored' },
        { name: 'hidden', goes_to: 'person', action: 'x', send: 'silent' },
      ],
    }),
    row('loud', { alerts: [{ name: 'down', goes_to: 'incident', action: 'x', send: 'page' }] }),
    row('later', { alerts: [{ wait_until: '2026-01-10', reason: 'ages out', send: 'stored' }] }),
  ]);
  assert.deepEqual(unreached(registry), ['quiet/hidden', 'quiet/intake']);
});

// The loader's SQL runs in CI against the runner's PostgreSQL. Elsewhere it needs a scratch database.
const dsn = process.env.ALERT_SORTER_TEST_DSN;
const needsDatabase = { skip: !dsn && !process.env.CI && 'set ALERT_SORTER_TEST_DSN to a scratch PostgreSQL' };
function database() {
  assert.ok(dsn, 'CI must give ALERT_SORTER_TEST_DSN');
  const psql = (cwd: string, ...args: string[]) => {
    const result = spawnSync('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', dsn, ...args], { cwd, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  psql(tmpdir(), '-c', 'DROP SCHEMA IF EXISTS alerts CASCADE');
  const sql = join(import.meta.dirname, '..', 'sql', 'catalog.sql');
  return {
    /** One run's files, as the sorter writes them, for a window that starts at `from`. */
    load: (run: string, from: number, events: EventRow[], faults: FaultRow[], clears: ClearRow[] = []) => {
      const dir = folder();
      const window = { run_id: run, run_at: iso(from + 24 * HOUR), window_start: iso(from), clears };
      writeCatalog(dir, window, events, faults);
      return psql(dir, '-v', `run=${run}`, '-f', sql);
    },
    query: (statement: string) => psql(tmpdir(), '-At', '-c', statement),
  };
}
/** A fault's episode as a run sees it: its records from `from` to `to`. */
const fault = (condition: string, from: number, to = from, more: Partial<FaultRow> = {}): FaultRow => ({
  component: 'job',
  condition,
  opened_at: iso(from),
  last_seen_at: iso(to),
  state: 'open',
  treatment: 'person',
  work_link: null,
  wait_until: null,
  closed_at: null,
  close_reason: null,
  ...more,
});
const event = (id: string, condition: string | null, at: number): EventRow => ({
  source: 'alert log',
  source_id: id,
  seen_at: iso(at),
  component: 'job',
  condition: condition ?? 'trade',
  severity: condition ? 'error' : 'info',
  text: 'it said "no"\\ \u0001 and\nthen',
  run_id: null,
  link: null,
  sent_to: { telegram: true },
  fault: condition,
});

test(
  'loading a run twice changes nothing, a fault gone quiet is closed, and an event past 90 days is not kept',
  needsDatabase,
  () => {
    const { load, query } = database();
    const now = Date.now();
    const first = [event('a', 'job_failed', now - 2 * HOUR), event('old', 'job_failed', now - 91 * 24 * HOUR)];
    const out = load(
      'run-1',
      now - 4 * HOUR,
      [...first, event('info', null, now - HOUR)],
      [fault('job_failed', now - 2 * HOUR)],
    );
    assert.match(out, /"events_new" : 2/);
    assert.match(load('run-1', now - 4 * HOUR, first, [fault('job_failed', now - 2 * HOUR)]), /already loaded/);
    load('run-2', now - 4 * HOUR, first, [fault('job_failed', now - 2 * HOUR)]);
    assert.equal(
      query(
        "SELECT state, event_count, (SELECT count(*) FROM alerts.event), (SELECT text FROM alerts.event WHERE source_id = 'a') FROM alerts.fault",
      ),
      'open|1|2|it said "no"\\ \u0001 and\nthen',
    );
    assert.equal(query("SELECT fault_id IS NULL FROM alerts.event WHERE source_id = 'info'"), 't');
    load('run-3', now - HOUR, [event('b', 'disk', now)], [fault('disk', now)]);
    assert.equal(
      query('SELECT condition, state, close_reason FROM alerts.fault ORDER BY 1'),
      'disk|open|\njob_failed|closed|quiet',
    );
  },
);

test(
  'a fault that closes and comes back is a new episode, and its events stay with their own episode',
  needsDatabase,
  () => {
    const { load, query } = database();
    const t = Date.now() - 20 * HOUR;
    // Episode 1: fires, then is cleared. A later copy of the same window opens nothing.
    load('r1', t - 2 * HOUR, [event('e1', 'job_failed', t)], [fault('job_failed', t)]);
    const cleared = { state: 'closed' as const, closed_at: iso(t + HOUR), close_reason: 'cleared' };
    load('r2', t - 2 * HOUR, [event('e1', 'job_failed', t)], [fault('job_failed', t, t, cleared)]);
    load('r3', t - 2 * HOUR, [event('e1', 'job_failed', t)], [fault('job_failed', t, t, cleared)]);
    // Episode 2: fires again after its clear, in the same window, which the run writes as two episodes.
    load(
      'r4',
      t,
      [event('e1', 'job_failed', t), event('e2', 'job_failed', t + 2 * HOUR)],
      [fault('job_failed', t, t, cleared), fault('job_failed', t + 2 * HOUR)],
    );
    // Episode 2 goes quiet; episode 3 starts with a record in a later window.
    load('r5', t + 5 * HOUR, [], []);
    load('r6', t + 5 * HOUR, [event('e3', 'job_failed', t + 7 * HOUR)], [fault('job_failed', t + 7 * HOUR)]);
    assert.equal(
      query(
        "SELECT state, coalesce(close_reason, ''), event_count FROM alerts.fault WHERE condition = 'job_failed' ORDER BY fault_id",
      ),
      'closed|cleared|1\nclosed|quiet|1\nopen||1',
    );
    assert.equal(
      query(
        "SELECT string_agg(e.source_id, ',' ORDER BY e.source_id) FROM alerts.event e JOIN alerts.fault f USING (fault_id) WHERE f.condition = 'job_failed' GROUP BY f.fault_id ORDER BY f.fault_id",
      ),
      'e1\ne2\ne3',
    );
  },
);

test('the catalog rows name only columns of their tables', () => {
  const sql = readFileSync(join(import.meta.dirname, '..', 'sql', 'catalog.sql'), 'utf8');
  const columns = (table: string) =>
    [
      ...(new RegExp(`CREATE TABLE IF NOT EXISTS alerts\\.${table} \\(([^;]*)\\);`).exec(sql)?.[1] ?? '').matchAll(
        /^ {2}([a-z_]+) /gm,
      ),
    ].map(([, name]) => name);
  const { observed } = sortAlerts(
    [
      {
        at: NOW,
        detail: { runtime: { component_id: 'x' }, alert_class: 'c', severity: 'error', severity_raw: 'error' },
        seen: { source: 's', id: '1' },
      },
    ],
    indexRegistry([row('x')]),
    rules,
  );
  const [event] = eventRows(observed);
  const [fault] = faultRows(observed, new Map());
  assert.deepEqual(
    Object.keys(event ?? {}).filter((key) => !columns('event').includes(key)),
    ['fault'],
  );
  assert.deepEqual(
    Object.keys(fault ?? {}).filter((key) => !columns('fault').includes(key)),
    [],
  );
});

test('a run writes the catalog of every source it read and says how much is undelivered, and a failed write fails it', async () => {
  const dir = folder();
  const log = join(dir, 'log', 'dt=2026-01-01');
  mkdirSync(log, { recursive: true });
  const line = (id: string, detail: object) => JSON.stringify({ id, time: iso(NOW - HOUR), detail });
  const failed = {
    runtime: { systemd_unit: 'job.service' },
    alert_class: 'job_failed',
    severity: 'error',
    severity_raw: 'error',
  };
  writeFileSync(
    join(log, 'a'),
    [line('p', { origin: 'probe', severity: 'info', severity_raw: 'info' }), line('f', failed)].join('\n'),
  );
  mkdirSync(join(dir, 'registry'));
  writeFileSync(join(dir, 'registry', 'job.yaml'), JSON.stringify(row('job', { owning_repo: 'other' })));
  const alarms = alarmFile({ MetricAlarms: [{ AlarmName: 'quiet', StateValue: 'OK' }], AlarmHistoryItems: [] });
  const settings = {
    log: join(dir, 'log'),
    registry: join(dir, 'registry'),
    report: join(dir, 'report.json'),
    quiet_hours: 6,
    probe_origin: 'probe',
    max_gap_hours: 7,
    served_repos: [],
    alarms,
    catalog: join(dir, 'catalog'),
  };
  const summary = await run(parseConfig(JSON.stringify(settings)), NOW);
  assert.deepEqual([summary.events, summary.faults, summary.undelivered, summary.alarm_records], [2, 1, 1, 0]);
  const rows = (name: string) =>
    readFileSync(join(settings.catalog, name), 'utf8')
      .trim()
      .split('\n')
      .map((text) => JSON.parse(text));
  assert.deepEqual(
    rows('events.ndjson').map((e) => [e.source_id, e.fault]),
    [
      ['p', null],
      ['f', 'job_failed'],
    ],
  );
  assert.deepEqual(
    rows('faults.ndjson').map((f) => [f.component, f.treatment, f.state]),
    [['job', 'unrouted', 'open']],
  );
  assert.deepEqual(rows('run.json'), [
    { run_id: `alert-sorter:${iso(NOW)}`, run_at: iso(NOW), window_start: iso(NOW - 6 * HOUR), clears: [] },
  ]);
  writeFileSync(join(dir, 'blocked'), '');
  await assert.rejects(run(parseConfig(JSON.stringify({ ...settings, catalog: join(dir, 'blocked') })), NOW));
});

test('a run that saw no fault still closes a fault gone quiet', needsDatabase, () => {
  const { load, query } = database();
  const t = Date.now() - 30 * HOUR;
  load('r1', t - 2 * HOUR, [event('e1', 'job_failed', t)], [fault('job_failed', t)]);
  // The next run's window starts after that record, and it saw nothing at all.
  load('r2', t + HOUR, [], []);
  assert.equal(query('SELECT state, close_reason FROM alerts.fault'), 'closed|quiet');
  assert.equal(query("SELECT closed FROM alerts.load WHERE run = 'r2'"), '1');
});

test('an alarm that clears and fires again in one window is two episodes', needsDatabase, () => {
  // Near the clock: the loader keeps no event older than 90 days.
  const now = Date.now();
  const at = (h: number) => now - 20 * HOUR + h * HOUR;
  const history = alarmFile({
    MetricAlarms: [{ AlarmName: 'deploy-missing', StateValue: 'ALARM', StateTransitionedTimestamp: iso(at(3)) }],
    AlarmHistoryItems: [
      change('deploy-missing', at(0), 'ALARM'),
      change('deploy-missing', at(1), 'OK'),
      change('deploy-missing', at(3), 'ALARM'),
    ],
  });
  const registry = indexRegistry([row('deploy', { alert_channel: 'cloudwatch-alarm:deploy-missing' })]);
  const { observed } = sortAlerts(readAlarms(history, now - 24 * HOUR, now), registry, { ...rules, now });
  const faults = faultRows(observed, new Map());
  assert.deepEqual(
    faults.map((f) => [f.opened_at, f.state, f.closed_at]),
    [
      [iso(at(0)), 'closed', iso(at(1))],
      [iso(at(3)), 'open', null],
    ],
  );
  const { load, query } = database();
  load('r1', now - 24 * HOUR, eventRows(observed), faults);
  assert.equal(
    query(
      "SELECT f.state, string_agg(e.seen_at::text, ',' ORDER BY e.seen_at) FROM alerts.fault f JOIN alerts.event e USING (fault_id) GROUP BY f.fault_id, f.state ORDER BY f.fault_id",
    )
      .split('\n')
      .map((line) => line.split('|')[0])
      .join(','),
    'closed,open',
  );
  assert.equal(query('SELECT count(*) FROM alerts.event GROUP BY fault_id ORDER BY fault_id'), '2\n1');
});

test('a fault opened before the window and cleared inside it closes its stored episode', needsDatabase, () => {
  // Near the clock: the loader keeps no event older than 90 days.
  const now = Date.now();
  const at = (h: number) => now - 20 * HOUR + h * HOUR;
  const registry = new Map([
    ...indexRegistry([row('deploy', { alert_channel: 'cloudwatch-alarm:deploy-missing' }), row('job')]),
    INCIDENT_ROW,
  ]);
  const checks = folder();
  mkdirSync(join(checks, 'job'));
  const findings = [
    { key: 'a', detail: 'failed' },
    { key: '/', detail: 'full', condition: 'disk_full' },
  ];
  // One run of the sorter: an alarm, a check result and the incident list, each as it stood at `h`.
  const sorted = (from: number, h: number, alarm: string, status: string, incident: string) => {
    const alarms = alarmFile({
      MetricAlarms: [{ AlarmName: 'deploy-missing', StateValue: alarm, StateTransitionedTimestamp: iso(at(h)) }],
      AlarmHistoryItems: [change('deploy-missing', at(h), alarm)],
    });
    writeFileSync(
      join(checks, 'job', 'latest.json'),
      // A bad result raises its failure and a finding condition of its own.
      JSON.stringify({
        check_id: 'job',
        status,
        ran_at: iso(at(h)),
        cadence_minutes: 60,
        findings: status === 'ok' ? [] : findings,
      }),
    );
    const list = join(folder(), 'incidents.json');
    const rows = [{ id: 'example-I1', sev: 'SEV2', state: incident, url: 'https://example.org/INC-1' }];
    writeFileSync(list, JSON.stringify({ generated_utc: iso(at(h)), rows }));
    // The run comes just after.
    const clock = at(h) + 60_000;
    const check = readChecks(checks, clock);
    const incidents = readIncidents(list, clock, 7 * HOUR);
    const records = [
      ...readAlarms(alarms, from, clock),
      ...tagged('checks', check.alerts),
      ...tagged('incidents', incidents.alerts),
      ...check.clears,
      ...(incidents.clears ?? []),
    ].sort((a, b) => a.at - b.at);
    const { observed } = sortAlerts(records, registry, { ...rules, now: clock });
    return [eventRows(observed), faultRows(observed, new Map()), clearRows(observed)] as const;
  };
  const { load, query } = database();
  load('r1', at(-1), ...sorted(at(-1), 0, 'ALARM', 'error', 'open'));
  assert.equal(query("SELECT count(*) FROM alerts.fault WHERE state = 'open'"), '4');
  // The next window starts after each fault fired: it sees only the clears.
  const [events, faults, clears] = sorted(at(2), 3, 'OK', 'ok', 'closed');
  assert.deepEqual(faults, []);
  load('r2', at(2), events, faults, clears);
  assert.equal(
    query(
      'SELECT component, condition, state, close_reason, closed_at = $$' +
        iso(at(3)) +
        '$$ FROM alerts.fault ORDER BY 1, 2',
    ),
    [
      'deploy|deploy-missing|closed|cleared|t',
      'incident records|open incident|closed|cleared|t',
      'job|check_failed|closed|cleared|t',
      'job|disk_full|closed|cleared|t',
    ].join('\n'),
  );
  assert.equal(query("SELECT closed FROM alerts.load WHERE run = 'r2'"), '4');
});

test('an acknowledged finding clears its stored episode', needsDatabase, () => {
  // Near the clock: the loader keeps no event older than 90 days.
  const at = (h: number) => Date.now() - 20 * HOUR + h * HOUR;
  const registry = indexRegistry([row('job')]);
  const checks = folder();
  mkdirSync(join(checks, 'job'));
  const findings = [
    { key: 'a', detail: 'failed' },
    { key: '/', detail: 'full', condition: 'disk_full' },
  ];
  const sorted = (h: number, more: Json) => {
    const result = { check_id: 'job', status: 'error', ran_at: iso(at(h)), cadence_minutes: 60, findings, ...more };
    writeFileSync(join(checks, 'job', 'latest.json'), JSON.stringify(result));
    const clock = at(h) + 60_000;
    const check = readChecks(checks, clock);
    const records = [...tagged('checks', check.alerts), ...check.clears].sort((a, b) => a.at - b.at);
    const { observed } = sortAlerts(records, registry, { ...rules, now: clock });
    return [eventRows(observed), faultRows(observed, new Map()), clearRows(observed)] as const;
  };
  const { load, query } = database();
  load('r1', at(-1), ...sorted(0, {}));
  assert.equal(
    query("SELECT string_agg(condition, ',' ORDER BY condition) FROM alerts.fault WHERE state = 'open'"),
    'check_failed,disk_full',
  );
  // The same bad result, now accepted by a person: it is information, so neither alert is still raised.
  const [events, faults, clears] = sorted(3, { acknowledged_reason: 'known' });
  assert.deepEqual(faults, []);
  load('r2', at(2), events, faults, clears);
  assert.equal(
    query("SELECT string_agg(condition || '|' || close_reason, ',' ORDER BY condition) FROM alerts.fault"),
    'check_failed|cleared,disk_full|cleared',
  );
});

/** An alert-log record from `runtime` at `at`. */
const logged = (at: number, runtime: Json, condition = 'job_failed') => ({
  at,
  detail: {
    runtime,
    alert_class: condition,
    identity_key: 'one',
    severity: 'error',
    severity_raw: 'error',
    body: 'it failed',
  },
});

test('a retired component gives no open fault, and its stored episode closes as retired', needsDatabase, () => {
  const at = (h: number) => Date.now() - 20 * HOUR + h * HOUR;
  const { load, query } = database();
  // Stored while it had no row: under the name its sender gave.
  const before = sortAlerts(
    tagged('checks', [logged(at(0), { component_id: 'old_run' }, 'check_overdue')]),
    indexRegistry([row('x')]),
    rules,
  );
  load('r1', at(-1), eventRows(before.observed), faultRows(before.observed, new Map()));
  assert.equal(query("SELECT component FROM alerts.fault WHERE state = 'open'"), 'component_id=old_run');
  // Its row is now retired, and the same check is overdue again inside the window.
  const registry = indexRegistry([row('old', { origin: 'systemd:old-run.service', lifecycle: 'retired' })]);
  const { observed } = sortAlerts(
    tagged('checks', [logged(at(1), { component_id: 'old_run' }, 'check_overdue')]),
    registry,
    rules,
  );
  const faults = faultRows(observed, new Map());
  assert.deepEqual(faults, []);
  load('r2', at(0.5), eventRows(observed), faults, clearRows(observed));
  assert.equal(query('SELECT state, close_reason FROM alerts.fault'), 'closed|retired');
});

test('an episode that opened while its row was in service closes when the row is retired', needsDatabase, () => {
  const at = (h: number) => Date.now() - 20 * HOUR + h * HOUR;
  const { load, query } = database();
  const sender = { systemd_unit: 'old-run.service' };
  // In service: the episode is stored under the row's id, not the unit's name.
  const before = sortAlerts(
    tagged('checks', [logged(at(0), sender)]),
    indexRegistry([row('old', { origin: 'systemd:old-run.service' })]),
    rules,
  );
  load('r1', at(-1), eventRows(before.observed), faultRows(before.observed, new Map()));
  assert.equal(query("SELECT component FROM alerts.fault WHERE state = 'open'"), 'old');
  const { observed } = sortAlerts(
    tagged('checks', [logged(at(1), sender)]),
    indexRegistry([row('old', { origin: 'systemd:old-run.service', lifecycle: 'retired' })]),
    rules,
  );
  load('r2', at(0.5), eventRows(observed), faultRows(observed, new Map()), clearRows(observed));
  assert.equal(query('SELECT state, close_reason FROM alerts.fault'), 'closed|retired');
});

test('an alert-log fault last seen before the window closes as quiet', needsDatabase, () => {
  const at = (h: number) => Date.now() - 40 * HOUR + h * HOUR;
  const log = folder();
  const day = (t: number) => join(log, `dt=${iso(t).slice(0, 10)}`);
  mkdirSync(day(at(0)), { recursive: true });
  writeFileSync(
    join(day(at(0)), 'a.json'),
    `${JSON.stringify({ time: iso(at(0)), detail: logged(at(0), { component_id: 'job' }).detail })}\n`,
  );
  const registry = indexRegistry([row('job')]);
  const { load, query } = database();
  // One run with a 24-hour window that holds the record, then one whose window has passed it.
  for (const [run, end] of [
    ['r1', at(2)],
    ['r2', at(26)],
  ] as const) {
    const { records } = readWindow(log, end - 24 * HOUR, end);
    const { observed } = sortAlerts(tagged('alert log', records), registry, { ...rules, now: end });
    load(run, end - 24 * HOUR, eventRows(observed), faultRows(observed, new Map()), clearRows(observed));
  }
  assert.equal(query('SELECT state, close_reason FROM alerts.fault'), 'closed|quiet');
});

test('a fault table made before the unrouted outcome takes an unrouted fault', needsDatabase, () => {
  const at = Date.now() - 2 * HOUR;
  const { load, query } = database();
  load('r1', at - HOUR, [], []);
  query(
    "ALTER TABLE alerts.fault DROP CONSTRAINT fault_treatment_check, ADD CONSTRAINT fault_treatment_check CHECK (treatment IN ('fix', 'fix-alert', 'person', 'incident', 'waiting'))",
  );
  load('r2', at - HOUR, [event('e1', 'job_failed', at)], [fault('job_failed', at, at, { treatment: 'unrouted' })]);
  assert.equal(query('SELECT treatment FROM alerts.fault'), 'unrouted');
});
