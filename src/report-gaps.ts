import { readFileSync } from 'node:fs';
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

function gaps(report: unknown) {
  if (!isObject(report) || !Array.isArray(report.items)) throw new Error();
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

function fail() {
  process.stderr.write('Could not summarize routing gaps\n');
  process.exitCode = 1;
}

process.stdout.on('error', fail);
try {
  if (process.argv.length !== 3) throw new Error();
  const path = required(process.argv[2]);
  const run_id = required(process.env.GITHUB_RUN_ID);
  const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const report = JSON.parse(utf8.decode(readFileSync(path)));
  process.stdout.write(`${JSON.stringify({ run_id, step: 'gaps', gaps: gaps(report) })}\n`);
} catch {
  fail();
}
