import { readFileSync } from 'node:fs';
import { isObject } from './log.ts';

function strings(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string' && item.trim())) throw new Error();
  return value;
}

function diagnose(message: string, entries: string[]) {
  if (!entries.length) return;
  console.error(`::error::${message}: ${JSON.stringify(entries)}`);
  process.exitCode = 1;
}

try {
  const [, , path] = process.argv;
  const run_id = process.env.GITHUB_RUN_ID;
  if (!path || process.argv.length !== 3 || !run_id?.trim()) throw new Error();
  const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const report: unknown = JSON.parse(utf8.decode(readFileSync(path)));
  if (!isObject(report)) throw new Error();
  const entries = strings(report.unreached);
  const ended_waits = strings(report.ended_waits);

  console.log(JSON.stringify({ run_id, step: 'unreached', entries, ended_waits }));
  diagnose('alerts for a person that reach nobody', entries);
  diagnose('known waits that ended while the alert still fires', ended_waits);
} catch {
  console.error('::error::expected GITHUB_RUN_ID and one valid treatment report');
  process.exitCode = 1;
}
