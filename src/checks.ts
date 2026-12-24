import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type AlertRecord, isObject, type Json, lostRecord, RunError, text } from './log.ts';

/** A check is overdue once a whole extra run is missing. */
const MISSED = 2;
/** The alerts that only a check result can raise, and so only a check result can end. */
export const CHECK_CONDITIONS = ['check_failed', 'check_overdue'];
const SEVERITY: Record<string, string> = { attention: 'warning', error: 'error' };

/**
 * An alert for each check whose newest result, `<check>/latest.json`, is bad or overdue.
 * A check that fails quietly, or stops, sends nothing to the alert log.
 * `settled` names the checks whose newest result is there, in time, and good or accepted.
 */
export function readChecks(
  folder: string,
  switchedOff: ReadonlySet<string>,
  now: number,
): { alerts: AlertRecord[]; settled: Set<string>; clears: AlertRecord[] } {
  let results = 0;
  const settled = new Set<string>();
  // A result in time ends the check's overdue alert, and a good or accepted one its failure: each is a clear.
  const clears: AlertRecord[] = [];
  const alerts = readdirSync(folder)
    .sort()
    .flatMap((name) => {
      const path = join(folder, name, 'latest.json');
      if (!existsSync(path)) return [];
      let result: unknown;
      try {
        result = JSON.parse(readFileSync(path, 'utf8'));
      } catch {
        return [{ at: now, detail: lostRecord(`${name}/latest.json`) }];
      }
      // Other results share the folder.
      if (!isObject(result) || !text(result.check_id) || result.status === undefined) return [];
      results++;
      const component = text(result.component_id) || text(result.check_id);
      if (switchedOff.has(component)) return [];
      const alert = judge(result, now);
      const clear = (condition: string) =>
        clears.push({
          at: Math.min(Date.parse(text(result.ran_at)), now),
          detail: {
            runtime: { component_id: component },
            alert_class: condition,
            identity_key: text(result.check_id),
            state: 'cleared',
          },
        });
      if (alert?.[0] !== 'check_overdue') clear('check_overdue');
      if (!alert || alert[1] === 'info') clear('check_failed');
      if (!alert || alert[1] === 'info') settled.add(text(result.check_id));
      if (!alert) return [];
      const [condition, severity, body, at] = alert;
      const detail = {
        runtime: { component_id: component },
        alert_class: condition,
        identity_key: text(result.check_id),
        severity,
        severity_raw: severity,
        body,
      };
      return [{ at, detail }];
    });
  // An empty copy looks like good news.
  if (results === 0) throw new RunError('the checks folder holds no check result');
  return { alerts, settled, clears };
}

function judge(result: Json, now: number): [condition: string, severity: string, body: string, at: number] | undefined {
  const ranAt = Date.parse(text(result.ran_at));
  const due = typeof result.cadence_minutes === 'number' ? result.cadence_minutes * MISSED * 60_000 : Infinity;
  const findings = Array.isArray(result.findings) ? result.findings.filter(isObject) : [];
  const body = [
    text(result.summary),
    ...findings.map((f) => `${text(f.key)}: ${text(f.detail) || text(f.message)}`),
  ].join('\n');
  if (!(now - ranAt <= due))
    return [
      'check_overdue',
      'error',
      `no result since ${text(result.ran_at) || 'an unknown time'}; the last one: ${body}`,
      now,
    ];
  if (result.status === 'ok') return undefined;
  // A bad result that a person has accepted is no alert.
  const severity = text(result.acknowledged_reason) ? 'info' : (SEVERITY[text(result.status)] ?? 'error');
  // Its own time: an old bad result must not reopen an issue that was closed since.
  return ['check_failed', severity, body, Math.min(ranAt, now)];
}
