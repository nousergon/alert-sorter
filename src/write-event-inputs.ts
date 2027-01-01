import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isObject } from './log.ts';
import { registryFilename } from './snapshot.ts';

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function readObject(path: string) {
  const value: unknown = JSON.parse(utf8.decode(readFileSync(path)));
  if (!isObject(value)) throw new Error();
  return value;
}

function fail() {
  process.stderr.write('Could not write event inputs\n');
  process.exitCode = 1;
}

process.stdout.on('error', fail);
try {
  const [, , path, index] = process.argv;
  if (!path || !index || process.argv.length !== 4) throw new Error();
  const config = readObject(path);
  const send_index = readObject(index);
  if (typeof config.registry !== 'string' || !config.registry.trim()) throw new Error();
  const folder = resolve(config.registry);
  const names = readdirSync(folder)
    .filter((name) => name.endsWith('.yaml'))
    .sort();
  if (!names.length) throw new Error();
  const registry_yaml: Record<string, string> = {};
  for (const name of names) {
    if (!registryFilename.test(name)) throw new Error();
    registry_yaml[name] = utf8.decode(readFileSync(join(folder, name)));
  }
  const generated_utc = `${new Date().toISOString().slice(0, 19)}Z`;
  process.stdout.write(JSON.stringify({ version: 1, generated_utc, config, registry_yaml, send_index }));
} catch {
  fail();
}
