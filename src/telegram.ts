import { hash } from 'node:crypto';
import timers from 'node:timers/promises';
import { createDelivery, type Receipt, type Send } from './alarm-delivery.ts';
import { eventTime, isObject, RunError } from './log.ts';
import { readParameter } from './parameter.ts';

export const receiptName = (key: string) => `${hash('sha256', key)}.json`;

export function receiptResult(key: string, source: string): Receipt {
  const saved: unknown = JSON.parse(source);
  if (
    isObject(saved) &&
    saved.key === key &&
    Number.isFinite(eventTime(saved.time)) &&
    (saved.result === 'accepted' || saved.result === 'rejected')
  )
    return saved.result;
  return 'unknown';
}

async function receipts(Bucket: string, prefix: string) {
  const { GetObjectCommand, PutObjectCommand, S3Client } = await import('@aws-sdk/client-s3');
  const client = new S3Client();
  const location = (key: string) => ({ Bucket, Key: `${prefix}/${receiptName(key)}` });

  async function write(key: string, result: Receipt | null) {
    await client.send(
      new PutObjectCommand({
        ...location(key),
        Body: JSON.stringify({ key, result, time: new Date().toISOString() }),
        ...(result === null && { IfNoneMatch: '*' }),
      }),
    );
  }

  async function claim(key: string): Promise<'new' | Receipt> {
    try {
      await write(key, null);
      return 'new';
    } catch (error) {
      if (!isObject(error) || !isObject(error.$metadata) || error.$metadata.httpStatusCode !== 412)
        throw new RunError('could not claim receipt');
    }
    try {
      const { Body } = await client.send(new GetObjectCommand(location(key)));
      if (!Body) return 'unknown';
      return receiptResult(key, await Body.transformToString());
    } catch {
      // An existing claim may already have sent the message.
    }
    return 'unknown';
  }

  return { claim, settle: write };
}

export async function telegram() {
  const {
    BOT_TOKEN_PARAM: bot,
    CHAT_ID_PARAM: chat,
    THREAD_ID_PARAM: thread,
    ALERT_SORTER_RECEIPTS: path,
  } = process.env;
  if ([bot, chat, thread, path].every((setting) => setting === undefined)) return;
  const [, bucket, prefix] = /^([^/\s]+)\/([^/\s].*)$/.exec(path ?? '') ?? [];
  if (!bot?.trim() || !chat?.trim() || (thread !== undefined && !thread.trim()) || !bucket || !prefix)
    throw new RunError('invalid delivery settings');

  const token = await readParameter(bot);
  const chat_id = await readParameter(chat);
  const topic = thread ? await readParameter(thread) : undefined;
  const message_thread_id = topic === undefined ? undefined : Number(topic);
  if (topic !== undefined && (!/^[1-9]\d*$/.test(topic) || !Number.isSafeInteger(message_thread_id)))
    throw new RunError('invalid delivery thread');

  const send: Send = async (text, silent, parse_mode) => {
    let waited = false;
    while (true) {
      const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(10_000),
        redirect: 'error',
        body: JSON.stringify({
          chat_id,
          message_thread_id,
          text: Array.from(text).slice(0, 4096).join(''),
          parse_mode,
          disable_notification: silent,
        }),
      });
      if (response.status === 400 && parse_mode) {
        parse_mode = undefined;
        continue;
      }
      if (response.status === 429 && !waited) {
        const answer: unknown = await response.json().catch(() => null);
        const seconds = isObject(answer) && isObject(answer.parameters) && answer.parameters.retry_after;
        if (typeof seconds === 'number' && Number.isInteger(seconds) && seconds >= 1 && seconds <= 20) {
          waited = true;
          await timers.setTimeout(seconds * 1000);
          continue;
        }
      }
      if (response.status >= 400 && response.status < 500) return { ok: false };
      if (response.status === 200) {
        const answer: unknown = await response.json();
        if (isObject(answer) && answer.ok === true) return { ok: true };
      }
      throw new RunError('unknown delivery result');
    }
  };

  return createDelivery(send, await receipts(bucket, prefix));
}
