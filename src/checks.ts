import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type AlertRecord, isObject, type Json, lostRecord, RunError, raisesAlert, text } from './log.ts';

/** A check is overdue once a whole extra run is missing. */
const MISSED = 2;
/** The alerts that only a check result can raise, and so only a check result can end. */
export const CHECK_CONDITIONS = ['check_failed', 'check_overdue'];
/** The condition of a clear that ends every finding condition of its check except the ones in its `raised`. */
export const FINDINGS = 'check findings';
const SEVERITY: Record<string, string> = { attention: 'warning', error: 'error' };

/**
 * An alert for each check whose newest result, `<check>/latest.json`, is bad or overdue.
 * A check that fails quietly, or stops, sends nothing to the alert log.
 * `settled` names the alerts that a check's newest result, there and in time, no longer raises:
 * `<check>` when it raises no `check_failed`, and `<check>:` for each finding condition it does not raise.
 * `good` has each component whose own check, the one with its name, is ok and in time, with the time of that result.
 */
export function readChecks(
  folder: string,
  now: number,
): { alerts: AlertRecord[]; settled: Set<string>; clears: AlertRecord[]; good: Map<string, number> } {
  let results = 0;
  const settled = new Set<string>();
  const clears: AlertRecord[] = [];
  const good = new Map<string, number>();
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
      const check = text(result.check_id);
      const component = text(result.component_id) || check;
      const raised = judge(result, now);
      // Not an accepted bad result: that one raises nothing either. One from after the log was copied may hide a newer failure.
      const ranAt = Date.parse(text(result.ran_at));
      if (!raised.length && check === component && ranAt <= now) good.set(component, ranAt);
      // A clear for each alert the result no longer raises, at its time: the catalog closes the episode it comes after.
      const clear = (condition: string, more: Json = {}) =>
        clears.push({
          at: Math.min(Date.parse(text(result.ran_at)), now),
          detail: {
            runtime: { component_id: component },
            alert_class: condition,
            identity_key: check,
            state: 'cleared',
            ...more,
          },
        });
      // Only an alert is still raised: an accepted result is information, and clears what it raised before.
      const alerting = raised.filter(([, severity]) => raisesAlert(severity)).map(([condition]) => condition);
      if (raised[0]?.[0] !== 'check_overdue') {
        clear('check_overdue');
        settled.add(`${check}:`);
        // A finding condition is known only to the result that raised it, so this clears each one it no longer raises.
        clear(FINDINGS, { raised: alerting });
        if (!alerting.includes('check_failed')) {
          settled.add(check);
          clear('check_failed');
        }
      }
      return raised.map(([condition, severity, body, at]) => ({
        at,
        detail: {
          runtime: { component_id: component },
          alert_class: condition,
          identity_key: CHECK_CONDITIONS.includes(condition) ? check : `${check}:${condition}`,
          severity,
          severity_raw: severity,
          body,
        },
      }));
    });
  // An empty copy looks like good news.
  if (results === 0) throw new RunError('the checks folder holds no check result');
  return { alerts, settled, clears, good };
}

/** Whether an alert came from a check result: a check condition, or a finding condition of a check that ran in time. */
export const raisedByCheck = (
  { instance, condition }: { instance: string; condition: string },
  settled: ReadonlySet<string>,
) =>
  CHECK_CONDITIONS.includes(condition) ||
  (instance.endsWith(`:${condition}`) && settled.has(instance.slice(0, -condition.length)));

/**
 * Whether the newest result no longer raises a check's alert. A finding condition's alert is gone from it
 * when the check ran in time: the caller asks only about an alert that no result raises now.
 */
export const isSettled = (instance: string, condition: string, settled: ReadonlySet<string>) =>
  CHECK_CONDITIONS.includes(condition) ? settled.has(instance) : settled.has(instance.slice(0, -condition.length));

type Raised = [condition: string, severity: string, body: string, at: number];

function judge(result: Json, now: number): Raised[] {
  const ranAt = Date.parse(text(result.ran_at));
  const due = typeof result.cadence_minutes === 'number' ? result.cadence_minutes * MISSED * 60_000 : Infinity;
  const findings = Array.isArray(result.findings) ? result.findings.filter(isObject) : [];
  const bodyOf = (some: readonly Json[]) =>
    [text(result.summary), ...some.map((f) => `${text(f.key)}: ${text(f.detail) || text(f.message)}`)].join('\n');
  if (!(now - ranAt <= due))
    return [
      [
        'check_overdue',
        'error',
        `no result since ${text(result.ran_at) || 'an unknown time'}; the last one: ${bodyOf(findings)}`,
        now,
      ],
    ];
  if (result.status === 'ok') return [];
  // A bad result that a person has accepted is no alert.
  const severity = text(result.acknowledged_reason) ? 'info' : (SEVERITY[text(result.status)] ?? 'error');
  // A finding's own condition, so that a registry row can route it by name; one named like a check's is none.
  const groups = Map.groupBy(findings, (f) => (CHECK_CONDITIONS.includes(text(f.condition)) ? '' : text(f.condition)));
  const unnamed = groups.get('');
  // Its own time: an old bad result must not reopen an issue that was closed since.
  const at = Math.min(ranAt, now);
  return [
    ...(unnamed || groups.size === 0 ? [['check_failed', severity, bodyOf(unnamed ?? []), at] as Raised] : []),
    ...[...groups]
      .filter(([condition]) => condition)
      .map(([condition, some]): Raised => [condition, severity, bodyOf(some), at]),
  ];
}
