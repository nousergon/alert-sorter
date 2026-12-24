import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { RunError } from '../src/log.ts';
import { readSecurity } from '../src/security.ts';

const NOW = Date.parse('2027-01-04T12:00:00Z');
const file = (content: unknown) => {
  const path = join(mkdtempSync(join(tmpdir(), 'security-')), 'findings.json');
  writeFileSync(path, JSON.stringify(content));
  return path;
};
const empty = { dependabot: [], code_scanning: [], secret_scanning: [], images: [], patch: [] };

test('a findings file that misses a list is a failed run, never read as nothing to fix', () => {
  const { patch: _, ...partial } = empty;
  assert.throws(() => readSecurity(file(partial), 'security', NOW), RunError);
  assert.throws(() => readSecurity(file('not a list'), 'security', NOW), RunError);
  assert.deepEqual(readSecurity(file(empty), 'security', NOW), []);
});

test('findings of one family make one alert at its worst severity, and an unknown severity is never downgraded', () => {
  const dep = (name: string, severity: string, created: string) => ({
    repository: { full_name: 'org/app' },
    dependency: { package: { ecosystem: 'pip', name } },
    security_advisory: { severity },
    created_at: created,
    html_url: 'https://example.invalid/a',
  });
  const alerts = readSecurity(
    file({
      ...empty,
      dependabot: [dep('django', 'medium', '2026-12-02T00:00:00Z'), dep('django', 'high', '2026-12-01T00:00:00Z')],
      code_scanning: [{ repository: { full_name: 'org/app' }, rule: { id: 'py/x', security_severity_level: 'odd' } }],
      secret_scanning: [
        { repository: { full_name: 'org/app' }, secret_type: 'aws_key', created_at: '2026-12-03T00:00:00Z' },
      ],
      images: [
        {
          repositoryName: 'app',
          imageScanStatus: { status: 'COMPLETE' },
          imageScanFindings: { findingSeverityCounts: { HIGH: 2, MEDIUM: 3 } },
        },
        { repositoryName: 'worker', imageScanStatus: { status: 'FAILED' } },
      ],
      patch: [
        { ResourceId: 'i-1', Status: 'NON_COMPLIANT', OverallSeverity: 'LOW' },
        { ResourceId: 'i-2', Status: 'COMPLIANT' },
      ],
    }),
    'security',
    NOW,
  );
  const by = Object.fromEntries(alerts.map((a) => [`${a.detail.alert_class} ${a.detail.identity_key}`, a]));
  assert.deepEqual(Object.keys(by).sort(), [
    'security_code_scanning org/app py/x',
    'security_dependabot org/app pip/django',
    'security_image app',
    'security_image_unscanned worker',
    'security_patch i-1',
    'security_secret org/app aws_key',
  ]);
  const django = by['security_dependabot org/app pip/django'];
  assert.equal(django?.detail.severity, 'error');
  assert.equal(django?.seen?.at, Date.parse('2026-12-01T00:00:00Z'));
  assert.match(String(django?.detail.body), /2 open findings/);
  assert.equal(by['security_code_scanning org/app py/x']?.detail.severity, 'error');
  assert.equal(by['security_secret org/app aws_key']?.detail.severity, 'critical');
  assert.match(String(by['security_image app']?.detail.body), /5 open findings/);
  assert.equal(by['security_image app']?.detail.severity, 'error');
  assert.equal(by['security_image_unscanned worker']?.detail.severity, 'error');
  assert.ok(
    alerts.every((a) => a.at === NOW && (a.detail.runtime as { component_id: string }).component_id === 'security'),
  );
});
