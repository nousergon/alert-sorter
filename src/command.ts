import { readFileSync } from 'node:fs';
import { isObject } from './log.ts';

export function readUtf8(path: string, ignoreBOM = true) {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM }).decode(readFileSync(path));
}

export function parseObject(text: string) {
  const value: unknown = JSON.parse(text);
  if (!isObject(value)) throw new Error();
  return value;
}

export function readObject(path: string) {
  return parseObject(readUtf8(path));
}

export function runCommand(message: string, action: () => void) {
  function fail() {
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  }

  process.stdout.on('error', fail);
  try {
    action();
  } catch {
    fail();
  }
}

export function runReport(message: string, report: (path: string, runId: string) => void) {
  runCommand(message, () => {
    const path = process.argv[2];
    const runId = process.env.GITHUB_RUN_ID;
    if (process.argv.length !== 3 || !path || !runId?.trim()) throw new Error();
    report(path, runId);
  });
}
