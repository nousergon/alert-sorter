import { faultKey } from './catalog.ts';
import { parseObject, readUtf8, runReport } from './command.ts';
import { isObject } from './log.ts';

const ascending = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function report(path: string, run_id: string) {
  const groups = new Map<string, { component: string; condition: string; count: number }>();
  let telegram = 0;
  const input = readUtf8(path, false);
  for (const line of input.split('\n')) {
    if (!line.trim()) continue;
    const { sent_to, component, condition } = parseObject(line);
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

runReport('Could not report Telegram deliveries', (path, runId) => {
  process.stdout.write(`${JSON.stringify(report(path, runId))}\n`);
});
