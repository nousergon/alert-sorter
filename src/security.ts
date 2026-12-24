import { readFileSync } from 'node:fs';
import { type AlertRecord, isObject, type Json, RunError, text } from './log.ts';

/** The lists the findings file must hold, each as returned by its own source. */
const LISTS = ['dependabot', 'code_scanning', 'secret_scanning', 'inspector', 'patch'] as const;

/** A source's severity, as an alert. One it doesn't know is an error: a finding is never quietly downgraded. */
const SEVERITY: Record<string, string> = {
  critical: 'critical',
  high: 'error',
  error: 'error',
  medium: 'warning',
  moderate: 'warning',
  warning: 'warning',
  low: 'warning',
  note: 'warning',
  informational: 'warning',
  untriaged: 'error',
};
const RANK = ['warning', 'error', 'critical'];

interface Family {
  condition: string;
  key: string;
  severity: string;
  since: number;
  count: number;
  link: string;
}

/**
 * An alert for each family of open security findings, at the run's time, like an alarm still firing: one family is
 * one repository and package (Dependabot), rule (code scanning) or secret type (secret scanning), one image
 * repository (Inspector) or one instance (patch compliance). A family that is fixed stops sending, so its issue
 * closes once it has been quiet. The file holds the open alerts of GitHub's organization endpoints, Inspector's
 * active findings and the patch compliance summaries, under `dependabot`, `code_scanning`, `secret_scanning`,
 * `inspector` and `patch`. Every list is required: a missing one would look like nothing to fix.
 */
export function readSecurity(path: string, component: string, now: number): AlertRecord[] {
  let file: unknown;
  try {
    file = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    file = undefined; // the parser's message quotes the file
  }
  if (!isObject(file) || !LISTS.every((name) => Array.isArray(file[name])))
    throw new RunError(`the security findings file must hold the lists ${LISTS.join(', ')}`);
  const items = (name: (typeof LISTS)[number]) => (file[name] as unknown[]).filter(isObject);
  const families = new Map<string, Family>();
  const add = (condition: string, key: string, severity: string, since: unknown, link: unknown) => {
    const id = `${condition}|${key}`;
    const known = families.get(id);
    const at = Date.parse(text(since));
    const level = SEVERITY[severity.toLowerCase()] ?? 'error';
    if (!known) {
      families.set(id, {
        condition,
        key,
        severity: level,
        since: Number.isNaN(at) ? now : at,
        count: 1,
        link: text(link),
      });
      return;
    }
    known.count++;
    if (RANK.indexOf(level) > RANK.indexOf(known.severity)) known.severity = level;
    if (at < known.since) known.since = at;
  };
  const repo = (alert: Json) => text(isObject(alert.repository) ? alert.repository.full_name : '') || 'unknown repo';

  for (const alert of items('dependabot')) {
    const pkg = isObject(alert.dependency) && isObject(alert.dependency.package) ? alert.dependency.package : {};
    const advisory = isObject(alert.security_advisory) ? alert.security_advisory : {};
    const family = `${text(pkg.ecosystem) || 'unknown'}/${text(pkg.name) || 'unknown'}`;
    add('security_dependabot', `${repo(alert)} ${family}`, text(advisory.severity), alert.created_at, alert.html_url);
  }
  for (const alert of items('code_scanning')) {
    const rule = isObject(alert.rule) ? alert.rule : {};
    const severity = text(rule.security_severity_level) || text(rule.severity);
    add(
      'security_code_scanning',
      `${repo(alert)} ${text(rule.id) || 'unknown rule'}`,
      severity,
      alert.created_at,
      alert.html_url,
    );
  }
  // A leaked secret is always critical: it can be used until it is revoked.
  for (const alert of items('secret_scanning'))
    add(
      'security_secret',
      `${repo(alert)} ${text(alert.secret_type) || 'unknown type'}`,
      'critical',
      alert.created_at,
      alert.html_url,
    );
  for (const finding of items('inspector')) {
    const resource = Array.isArray(finding.resources) && isObject(finding.resources[0]) ? finding.resources[0] : {};
    const details = isObject(resource.details) ? resource.details : {};
    const image = isObject(details.awsEcrContainerImage) ? details.awsEcrContainerImage : {};
    add(
      'security_image',
      text(image.repositoryName) || text(resource.id) || 'unknown image',
      text(finding.severity),
      finding.firstObservedAt,
      '',
    );
  }
  for (const summary of items('patch')) {
    if (summary.Status !== 'NON_COMPLIANT') continue;
    add('security_patch', text(summary.ResourceId) || 'unknown instance', text(summary.OverallSeverity), undefined, '');
  }

  return [...families.values()]
    .sort((a, b) => (a.condition + a.key).localeCompare(b.condition + b.key))
    .map((f) => ({
      at: now,
      detail: {
        runtime: { component_id: component },
        alert_class: f.condition,
        identity_key: f.key,
        state: 'opened',
        severity: f.severity,
        severity_raw: f.severity,
        body: `${f.key}: ${f.count} open finding${f.count === 1 ? '' : 's'}, the oldest from ${new Date(f.since).toISOString()}${f.link ? `, ${f.link}` : ''}`,
      },
      seen: { source: 'security', id: `${f.condition}|${f.key}@${new Date(f.since).toISOString()}`, at: f.since },
    }));
}
