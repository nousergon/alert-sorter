import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readObject, readUtf8, runCommand } from './command.ts';
import { registryFilename } from './snapshot.ts';

runCommand('Could not write event inputs', () => {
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
    registry_yaml[name] = readUtf8(join(folder, name));
  }
  const generated_utc = `${new Date().toISOString().slice(0, 19)}Z`;
  process.stdout.write(JSON.stringify({ version: 1, generated_utc, config, registry_yaml, send_index }));
});
