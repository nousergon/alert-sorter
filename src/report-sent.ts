import { readFileSync } from 'node:fs';
import { faultKey } from './catalog.ts';
import { isObject } from './log.ts';

const ascending = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function report(path: string, run_id: string) {
  const groups = new Map<string, { component: string; condition: string; count: number }>();
  let telegram = 0;
  const input = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path));
  for (const line of input.split('\n')) {
    if (!line.trim()) continue;
    const row: unknown = JSON.parse(line);
    if (!isObject(row)) throw new Error();
    const { sent_to, component, condition } = row;
    if (!isObject(sent_to) || sent_to.telegram !== true) continue;
    if (typeof component !== 'string' || typeof condition !== 'string') throw new Error();
    telegram++;
    const key = faultKey({ component, condition });
    const group = groups.get(key);
    if (group) group.count++;
    else groups.set(key, { component, condition, count: 1 });
  }
  const by_alert = [...groups.values()]
    .sort((a, b) => b.count - a.count || ascending(a.component, b.component) || ascending(a.condition, b.condition))
    .slice(0, 25);
  return { run_id, step: 'sent', telegram, by_alert };
}

function fail() {
  process.stderr.write('Could not report Telegram deliveries\n');
  process.exitCode = 1;
}

process.stdout.on('error', fail);
try {
  const path = process.argv[2];
  const runId = process.env.GITHUB_RUN_ID;
  if (process.argv.length !== 3 || !path || !runId?.trim()) throw new Error();
  console.log(JSON.stringify(report(path, runId)));
} catch {
  fail();
}
