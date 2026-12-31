import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isObject } from '../src/log.ts';

export const alert = {
  id: 'event-1',
  time: '2026-01-01T01:00:00Z',
  detail: {
    runtime: { systemd_unit: 'watch.service' },
    alert_class: 'failed',
    severity: 'error',
    severity_raw: 'error',
    body: 'private body: worker.service',
  },
};
export const timestamp = '2026-01-01T00:59:59.123+0000';
export const alarm = {
  id: 'event-2',
  time: alert.time,
  source: 'aws.cloudwatch',
  'detail-type': 'CloudWatch Alarm State Change',
  detail: { alarmName: 'late', state: { value: 'ALARM', timestamp, reason: 'private reason' } },
};

export function writeConfig(registry: string) {
  const path = join(registry, 'config.json');
  writeFileSync(
    join(registry, 'job.yaml'),
    'component_id: job\norigin: systemd:worker.service\nowning_repo: served\nsource_paths: [src]\ncheck: test\n',
  );
  writeFileSync(
    path,
    JSON.stringify({
      registry,
      log: registry,
      report: join(registry, 'report'),
      quiet_hours: 24,
      probe_origin: 'probe',
      max_gap_hours: 2,
      served_repos: ['served'],
      watchers: { 'watch.service': ': (.+)$' },
      rows: { job: { alerts: [{ name: 'late', goes_to: 'incident' }] } },
    }),
  );
  return path;
}

/** An index as nousergon-lib's component_registry writes it. */
export function sendIndex(kinds: Record<string, unknown>) {
  const entries = Object.entries(kinds).map(([name, entry]) => [
    name,
    isObject(entry) ? { component_id: 'job', ...entry } : entry,
  ]);
  return { schema_version: 1, kinds: Object.fromEntries(entries), muted_topics: { alerts: 'alerts-muted' } };
}
