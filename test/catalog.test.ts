import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readAlarms } from '../src/alarms.ts';
import { clearRows, eventRows, faultRows, tagged, undelivered } from '../src/catalog.ts';
import { readChecks } from '../src/checks.ts';
import { readCrucible } from '../src/crucible.ts';
import { INCIDENT_ROW, readIncidents } from '../src/incidents.ts';
import { type Json, readRecords, readWindow } from '../src/log.ts';
import { parseConfig, run } from '../src/main.ts';
import { indexRegistry, readRegistry, rowsOf, unreached } from '../src/registry.ts';
import { sortAlerts } from '../src/sort.ts';
import { receiptName } from '../src/telegram.ts';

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
  // The daily notice's send marker shares the folder and is no alert record.
  mkdirSync(join(dir, 'daily-notice'));
  writeFileSync(join(dir, 'daily-notice', '2026-01-01.json'), '{}');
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
  const markersOnly = folder();
  mkdirSync(join(markersOnly, 'daily-notice'));
  writeFileSync(join(markersOnly, 'daily-notice', '2026-01-01.json'), '{}');
  assert.throws(() => readCrucible(markersOnly, FROM, NOW), /no alert record/);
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

test('a message that the sorter sent is missing from the count', async () => {
  const dir = folder();
  const receipts = join(dir, 'receipts');
  const catalog = join(dir, 'catalog');
  const registry = join(dir, 'registry');
  const log = join(dir, 'dt=2026-01-01');
  mkdirSync(log);
  mkdirSync(registry);
  writeFileSync(join(registry, 'job.yaml'), JSON.stringify(row('job')));
  const time = iso(NOW - HOUR);
  const detail = { origin: 'probe', alert_class: 'test', handed_over: true, severity: 'info', severity_raw: 'info' };
  const results = { sent: 'accepted', failed: 'rejected', claimed: null, broken: null, wrong: 'accepted' };
  writeFileSync(
    join(log, 'a'),
    Object.keys(results)
      .map((id) => JSON.stringify({ id, time, detail }))
      .join('\n'),
  );
  const config = parseConfig(
    JSON.stringify({
      log: dir,
      registry,
      receipts,
      catalog,
      report: join(dir, 'report.json'),
      quiet_hours: 6,
      probe_origin: 'probe',
      max_gap_hours: 7,
      served_repos: [],
    }),
  );
  await assert.rejects(run(config, NOW), { code: 'ENOENT' });
  mkdirSync(receipts);
  for (const [id, result] of Object.entries(results)) {
    const key = JSON.stringify(['alert log', id]);
    const body = JSON.stringify({ key: id === 'wrong' ? 'other' : key, result, time });
    writeFileSync(join(receipts, receiptName(key)), id === 'broken' ? '{' : body);
  }
  await run(config, NOW);
  const events = readFileSync(join(catalog, 'events.ndjson'), 'utf8').trim().split('\n');
  assert.deepEqual(
    events.map((line) => JSON.parse(line).sent_to),
    [{ telegram: true }, { telegram: false }, { telegram: null }, { telegram: null }, { telegram: null }],
  );
});

test("a sender's own delivery is lost", () => {
  const channels = { telegram: true, sns: true };
  const detail = { alert_class: 'job_failed', handed_over: true, severity: 'error', channels };
  const { records } = readRecords(JSON.stringify({ id: 'job-1', time: iso(NOW), detail }));
  const { observed } = sortAlerts(records, indexRegistry([]), rules);
  const receipts = folder();
  assert.deepEqual(eventRows(observed, receipts)[0]?.sent_to, { telegram: true, sns: true });
  const key = JSON.stringify(['alert log', 'job-1']);
  writeFileSync(join(receipts, receiptName(key)), JSON.stringify({ key, result: 'rejected', time: iso(NOW) }));
  assert.deepEqual(eventRows(observed, receipts)[0]?.sent_to, { telegram: false, sns: true });
  assert.deepEqual(eventRows(observed)[0]?.sent_to, { telegram: true, sns: true });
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

test('the catalog misses quiet alarms with zero or several owners, leaves them open after repair or hides a failed write', async () => {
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
  const claim = (id: string, name: string) =>
    writeFileSync(join(dir, 'registry', `${id}.yaml`), JSON.stringify(row(id, { alerts: [{ name }] })));
  claim('alert-sorter', 'both');
  claim('other', 'both');
  const quiet = { AlarmName: 'quiet', StateValue: 'OK', ActionsEnabled: false };
  const inventory = {
    MetricAlarms: [quiet, { AlarmName: 'job', StateValue: 'OK' }],
    CompositeAlarms: [{ AlarmName: 'both', StateValue: 'OK' }],
    AlarmHistoryItems: [],
  };
  const alarms = alarmFile({ ...inventory, MetricAlarms: [...inventory.MetricAlarms, {}, null] });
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
  const config = parseConfig(JSON.stringify(settings));
  const summary = await run(config, NOW);
  assert.deepEqual([summary.events, summary.faults, summary.undelivered, summary.alarm_records], [3, 2, 2, 0]);
  assert.equal(summary.alarms_without_row, 4);
  assert.deepEqual(JSON.parse(readFileSync(settings.report, 'utf8')).alarms_without_row, [
    'both',
    'quiet',
    'unnamed',
    'unnamed',
  ]);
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
      [`alarm_without_row:alarm_without_row@${iso(NOW)}`, 'alarm_without_row'],
    ],
  );
  assert.deepEqual(
    rows('faults.ndjson').map((f) => [f.component, f.treatment, f.state]),
    [
      ['job', 'unrouted', 'open'],
      ['alert-sorter', 'unrouted', 'open'],
    ],
  );
  const warning = rows('events.ndjson')[2];
  assert.deepEqual([warning.severity, warning.text], ['warning', 'both\nquiet\nunnamed\nunnamed']);
  assert.deepEqual(rows('run.json'), [
    { run_id: `alert-sorter:${iso(NOW)}`, run_at: iso(NOW), window_start: iso(NOW - 6 * HOUR), clears: [] },
  ]);

  // The last missing row is in place and only one row still claims the composite alarm.
  claim('other', 'quiet');
  writeFileSync(alarms, JSON.stringify(inventory));
  assert.equal((await run(config, NOW + HOUR)).alarms_without_row, 0);
  assert.equal(rows('events.ndjson').length, 2);
  assert.deepEqual(rows('run.json')[0].clears, [
    { component: 'alert-sorter', condition: 'alarm_without_row', cleared_at: iso(NOW + HOUR) },
  ]);
  writeFileSync(join(dir, 'blocked'), '');
  await assert.rejects(run(parseConfig(JSON.stringify({ ...settings, catalog: join(dir, 'blocked') })), NOW));
});

test('an alarm that clears and fires again in one window is two episodes', () => {
  const now = NOW;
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
  // Each event names its fault's condition; the loader gives it the episode that had opened by its time.
  assert.deepEqual(
    eventRows(observed).map((e) => [e.seen_at, e.fault]),
    [at(0), at(1), at(3)].map((h) => [iso(h), 'deploy-missing']),
  );
});

test('a fault opened before the window and cleared inside it is written as a clear of each of its alerts', () => {
  const now = NOW;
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
  assert.deepEqual(
    sorted(at(-1), 0, 'ALARM', 'error', 'open')[1].map((f) => [f.component, f.condition, f.state]),
    [
      ['deploy', 'deploy-missing', 'open'],
      ['job', 'check_failed', 'open'],
      ['job', 'disk_full', 'open'],
      ['incident records', 'open incident', 'open'],
    ],
  );
  // The next window starts after each fault fired: it sees only the clears.
  const [, faults, clears] = sorted(at(2), 3, 'OK', 'ok', 'closed');
  assert.deepEqual(faults, []);
  // A check result in time clears its overdue alert; a finding clear names the conditions still raised (none).
  const cleared = iso(at(3));
  assert.deepEqual(clears, [
    { component: 'deploy', condition: 'deploy-missing', cleared_at: cleared },
    { component: 'job', condition: 'check_overdue', cleared_at: cleared },
    { component: 'job', condition: null, cleared_at: cleared, check: 'job', raised: [] },
    { component: 'job', condition: 'check_failed', cleared_at: cleared },
    { component: 'incident records', condition: 'open incident', cleared_at: cleared },
  ]);
});

test('an acknowledged finding is written as a clear of its failure and its finding conditions', () => {
  const at = (h: number) => NOW - 20 * HOUR + h * HOUR;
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
  assert.deepEqual(
    sorted(0, {})[1].map((f) => f.condition),
    ['check_failed', 'disk_full'],
  );
  // The same bad result, now accepted by a person: it is information, so neither alert is still raised.
  const [, faults, clears] = sorted(3, { acknowledged_reason: 'known' });
  assert.deepEqual(faults, []);
  const cleared = iso(at(3));
  assert.deepEqual(clears, [
    { component: 'job', condition: 'check_overdue', cleared_at: cleared },
    { component: 'job', condition: null, cleared_at: cleared, check: 'job', raised: [] },
    { component: 'job', condition: 'check_failed', cleared_at: cleared },
  ]);
});

test('a finding condition that stops while another stays raised is cleared, and the clear names the one still raised', () => {
  const at = (h: number) => NOW - 20 * HOUR + h * HOUR;
  const registry = indexRegistry([row('job')]);
  const checks = folder();
  mkdirSync(join(checks, 'job'));
  const disk = { key: '/', detail: 'full', condition: 'disk_full' };
  const memory = { key: 'mem', detail: 'low', condition: 'memory_low' };
  const sorted = (h: number, findings: Json[]) => {
    const result = { check_id: 'job', status: 'attention', ran_at: iso(at(h)), cadence_minutes: 60, findings };
    writeFileSync(join(checks, 'job', 'latest.json'), JSON.stringify(result));
    const clock = at(h) + 60_000;
    const check = readChecks(checks, clock);
    const records = [...tagged('checks', check.alerts), ...check.clears].sort((a, b) => a.at - b.at);
    return clearRows(sortAlerts(records, registry, { ...rules, now: clock }).observed);
  };
  sorted(0, [disk, memory]);
  const finding = sorted(3, [disk]).filter((clear) => clear.check);
  assert.deepEqual(finding, [
    { component: 'job', condition: null, cleared_at: iso(at(3)), check: 'job', raised: ['disk_full'] },
  ]);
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

test('a retired component gives no open fault, and is written as a retired clear', () => {
  const at = (h: number) => NOW - 20 * HOUR + h * HOUR;
  // While it had no row, its fault is stored under the name its sender gave.
  const before = sortAlerts(
    tagged('checks', [logged(at(0), { component_id: 'old_run' }, 'check_overdue')]),
    indexRegistry([row('x')]),
    rules,
  );
  assert.deepEqual(
    faultRows(before.observed, new Map()).map((f) => f.component),
    ['component_id=old_run'],
  );
  // Its row is now retired, and the same check is overdue again inside the window.
  const registry = indexRegistry([row('old', { origin: 'systemd:old-run.service', lifecycle: 'retired' })]);
  const { observed } = sortAlerts(
    tagged('checks', [logged(at(1), { component_id: 'old_run' }, 'check_overdue')]),
    registry,
    rules,
  );
  assert.deepEqual(faultRows(observed, new Map()), []);
  // Under both names, so the episode stored under the sender's name closes too.
  assert.deepEqual(clearRows(observed), [
    { component: 'component_id=old_run', condition: null, cleared_at: iso(at(1)), reason: 'retired' },
    { component: 'old', condition: null, cleared_at: iso(at(1)), reason: 'retired' },
  ]);
});

test('a retired check alias closes the fault stored under its former row without clearing a live check', () => {
  const live = row('old-probe');
  const retired = row('ended-probes', { alias_ids: ['old-probe'], lifecycle: 'retired' });
  const overdue = (hour: number) =>
    tagged('checks', [logged(FROM + hour * HOUR, { component_id: 'old-probe' }, 'check_overdue')]);
  const before = sortAlerts(overdue(10), indexRegistry([live]), rules);
  assert.deepEqual(
    faultRows(before.observed, new Map()).map((f) => f.component),
    ['old-probe'],
  );

  const check = overdue(11);
  const { observed } = sortAlerts(check, indexRegistry([retired]), rules);
  assert.deepEqual(faultRows(observed, new Map()), []);
  const clear = { condition: null, cleared_at: iso(FROM + 11 * HOUR), reason: 'retired' };
  assert.deepEqual(clearRows(observed), [
    { component: 'component_id=old-probe', ...clear },
    { component: 'ended-probes', ...clear },
    { component: 'old-probe', ...clear },
  ]);

  const shared = sortAlerts(check, indexRegistry([retired, live]), rules);
  assert.deepEqual(
    faultRows(shared.observed, new Map()).map((f) => f.component),
    ['old-probe'],
  );
  assert.deepEqual(clearRows(shared.observed), []);
});

test('an episode that opened while its row was in service is written as a retired clear of that row', () => {
  const at = (h: number) => NOW - 20 * HOUR + h * HOUR;
  const sender = { systemd_unit: 'old-run.service' };
  // In service: the episode is under the row's id, not the unit's name.
  const before = sortAlerts(
    tagged('checks', [logged(at(0), sender)]),
    indexRegistry([row('old', { origin: 'systemd:old-run.service' })]),
    rules,
  );
  assert.deepEqual(
    faultRows(before.observed, new Map()).map((f) => f.component),
    ['old'],
  );
  const { observed } = sortAlerts(
    tagged('checks', [logged(at(1), sender)]),
    indexRegistry([row('old', { origin: 'systemd:old-run.service', lifecycle: 'retired' })]),
    rules,
  );
  assert.deepEqual(faultRows(observed, new Map()), []);
  assert.deepEqual(clearRows(observed), [
    { component: 'systemd_unit=old-run.service', condition: null, cleared_at: iso(at(1)), reason: 'retired' },
    { component: 'old', condition: null, cleared_at: iso(at(1)), reason: 'retired' },
  ]);
});

test('an alert-log fault last seen before the window is not written again', () => {
  const at = (h: number) => NOW - 40 * HOUR + h * HOUR;
  const log = folder();
  const day = (t: number) => join(log, `dt=${iso(t).slice(0, 10)}`);
  mkdirSync(day(at(0)), { recursive: true });
  writeFileSync(
    join(day(at(0)), 'a.json'),
    `${JSON.stringify({ time: iso(at(0)), detail: logged(at(0), { component_id: 'job' }).detail })}\n`,
  );
  const registry = indexRegistry([row('job')]);
  // One run with a 24-hour window that holds the record, then one whose window has passed it: the loader
  // closes the stored episode as quiet because the second run writes nothing for it.
  const written = [at(2), at(26)].map((end) => {
    const { records } = readWindow(log, end - 24 * HOUR, end);
    const { observed } = sortAlerts(tagged('alert log', records), registry, { ...rules, now: end });
    return [faultRows(observed, new Map()).length, clearRows(observed).length];
  });
  assert.deepEqual(written, [
    [1, 0],
    [0, 0],
  ]);
});
