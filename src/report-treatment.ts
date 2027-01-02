import { readObject, runReport } from './command.ts';

function strings(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string' && item.trim())) throw new Error();
  return value;
}

function diagnose(message: string, entries: string[]) {
  if (!entries.length) return;
  console.error(`::error::${message}: ${JSON.stringify(entries)}`);
  process.exitCode = 1;
}

runReport('::error::expected GITHUB_RUN_ID and one valid treatment report', (path, run_id) => {
  const report = readObject(path);
  const entries = strings(report.unreached);
  const ended_waits = strings(report.ended_waits);

  process.stdout.write(`${JSON.stringify({ run_id, step: 'unreached', entries, ended_waits })}\n`);
  diagnose('alerts for a person that reach nobody', entries);
  diagnose('known waits that ended while the alert still fires', ended_waits);
});
