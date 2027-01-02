import { readObject, runReport } from './command.ts';
import { isObject } from './log.ts';
import type { Outcome } from './sort.ts';

const isGap: Record<Outcome, boolean> = {
  incident: false,
  'fix-alert': true,
  fix: false,
  person: false,
  unrouted: true,
  waiting: false,
};

function required(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error();
  return value;
}

function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function gaps(path: string) {
  const report = readObject(required(path));
  if (!Array.isArray(report.items)) throw new Error();
  const groups = new Map<string, { outcome: string; reason: string; count: number; components: Set<string> }>();
  for (const item of report.items) {
    if (!isObject(item) || !Array.isArray(item.alerts)) throw new Error();
    const component = required(item.component);
    const outcome = required(item.outcome);
    if (!Object.hasOwn(isGap, outcome)) throw new Error();
    for (const alert of item.alerts) {
      if (!isObject(alert) || typeof alert.open !== 'boolean') throw new Error();
      const raw = required(alert.reason);
      if (!alert.open || !isGap[outcome as Outcome]) continue;
      const reason = raw.startsWith('no registry row for ')
        ? 'no registry row'
        : raw.replace(/^fixes are not drafted for /, 'not served: ');
      const key = JSON.stringify([outcome, reason]);
      const group = groups.get(key) ?? { outcome, reason, count: 0, components: new Set<string>() };
      group.count++;
      group.components.add(component);
      groups.set(key, group);
    }
  }
  return [...groups.values()]
    .sort((a, b) => compare(a.outcome, b.outcome) || compare(a.reason, b.reason))
    .map((group) => ({ ...group, components: [...group.components].sort() }));
}

runReport('Could not summarize routing gaps', (path, run_id) => {
  process.stdout.write(`${JSON.stringify({ run_id, step: 'gaps', gaps: gaps(path) })}\n`);
});
