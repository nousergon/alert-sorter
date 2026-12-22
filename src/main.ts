import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export type Log = (event: string, fields?: Record<string, unknown>) => void;

/** The program. It gets what it needs from its caller, so a test can call it. */
export async function main(args: readonly string[], log: Log): Promise<void> {
  log('hello', { args: args.length });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const run = randomUUID();
  const log: Log = (event, fields) =>
    void process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), run, event, ...fields })}\n`);
  try {
    await main(process.argv.slice(2), log);
    log('done');
  } catch (error) {
    log('failed', { error: error instanceof Error ? error.name : 'unknown' });
    process.exitCode = 1;
  }
}
