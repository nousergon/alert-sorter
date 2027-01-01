import { mkdtempDisposableSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHandler as eventHandler } from './lambda.ts';
import { eventTime, isObject, RunError } from './log.ts';
import { telegram } from './telegram.ts';

export const registryFilename = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*\.yaml$/;

async function fetchSnapshot(bucket: string, key: string) {
  const { GetObjectCommand, S3Client } = await import('@aws-sdk/client-s3');
  const { Body } = await new S3Client().send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  if (!Body) throw new RunError('missing snapshot body');
  return Body.transformToString();
}

function parseSnapshot(source: string) {
  const value: unknown = JSON.parse(source);
  if (!isObject(value) || value.version !== 1) throw new RunError('unsupported snapshot');
  const { generated_utc, config, registry_yaml, send_index } = value;
  if (
    typeof generated_utc !== 'string' ||
    !Number.isFinite(eventTime(generated_utc)) ||
    !isObject(config) ||
    !isObject(registry_yaml) ||
    !isObject(send_index)
  )
    throw new RunError('invalid snapshot');
  const files = Object.entries(registry_yaml).map(([name, body]) => {
    if (!registryFilename.test(name) || typeof body !== 'string') throw new RunError('invalid registry file');
    return { name, body };
  });
  if (!files.length) throw new RunError('empty registry');
  return { generated_utc, config, files, send_index };
}

export function createHandler(fetch = fetchSnapshot) {
  let delivery: ReturnType<typeof telegram> | undefined;
  return async (event: unknown) => {
    let step = 'snapshot';
    try {
      const { ALERT_SORTER_SNAPSHOT_BUCKET: bucket, ALERT_SORTER_SNAPSHOT_KEY: key } = process.env;
      if (!bucket?.trim() || !key?.trim()) throw new RunError('missing snapshot location');
      const { generated_utc, config, files, send_index } = parseSnapshot(await fetch(bucket, key));
      step = 'files';
      using folder = mkdtempDisposableSync(join(tmpdir(), 'sorter-'));
      const registry = folder.path;
      for (const { name, body } of files) writeFileSync(join(registry, name), body);
      const path = join(registry, 'config.json');
      const index = join(registry, 'send.json');
      writeFileSync(path, JSON.stringify({ ...config, registry }));
      writeFileSync(index, JSON.stringify(send_index));
      step = 'delivery';
      delivery ??= telegram().catch((error) => {
        delivery = undefined;
        throw error;
      });
      const decide = eventHandler(await delivery);
      step = 'decision';
      const result = await decide(event, { path, index, rules_from: generated_utc });
      step = 'files';
      return result;
    } catch (error) {
      throw new RunError(`${step}: ${error instanceof Error ? error.constructor.name : 'Error'}`);
    }
  };
}

export const handler = createHandler();
