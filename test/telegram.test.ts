import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { type TestContext, test } from 'node:test';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { type GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { RunError } from '../src/log.ts';
import { telegram } from '../src/telegram.ts';

const decision = {
  source: 'cloudwatch',
  source_id: 'change',
  component: 'job',
  condition: 'late',
  state: 'opened',
  action: 'Check <queue>',
  delivery: 'telegram_silent',
} as const;

function setup(t: TestContext) {
  const previous = process.env;
  process.env = { ...previous, BOT_TOKEN_PARAM: 'bot', CHAT_ID_PARAM: 'chat', ALERT_SORTER_RECEIPTS: 'bucket/a/b' };
  delete process.env.THREAD_ID_PARAM;
  t.after(() => {
    process.env = previous;
  });
  const values: Record<string, string> = { bot: 'token', chat: 'destination', thread: '42' };
  t.mock.method(SSMClient.prototype, 'send', async ({ input }: GetParameterCommand) => {
    assert.equal(input.WithDecryption, true);
    return { Parameter: { Value: values[input.Name ?? ''] } };
  });
  const requests: Request[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    requests.push(new Request(url, init));
    return Response.json({ ok: true, result: 'private' });
  });
  return { values, requests };
}

test('one alarm change is sent twice or a silent message rings', async (t) => {
  const { requests } = setup(t);
  process.env.THREAD_ID_PARAM = 'thread';
  const key = JSON.stringify([decision.source, decision.source_id]);
  const location = { Bucket: 'bucket', Key: `a/b/${hash('sha256', key)}.json` };
  const writes: string[] = [];
  t.mock.method(S3Client.prototype, 'send', async (command: PutObjectCommand | GetObjectCommand) => {
    if (command instanceof GetObjectCommand) {
      assert.deepEqual(command.input, location);
      const body = writes.at(-1);
      return { Body: { transformToString: async () => body } };
    }
    assert.ok(command instanceof PutObjectCommand);
    const { Body, IfNoneMatch, ...target } = command.input;
    assert.deepEqual(target, location);
    if (IfNoneMatch === '*' && writes.length) throw Object.assign(new Error(), { $metadata: { httpStatusCode: 412 } });
    assert.equal(IfNoneMatch, writes.length ? undefined : '*');
    writes.push(String(Body));
  });
  const timeout = t.mock.method(AbortSignal, 'timeout');
  const deliver = await telegram();
  assert.ok(deliver);
  assert.deepEqual(await Promise.all([deliver(decision), deliver(decision)]), ['accepted', 'unknown']);
  assert.equal(await deliver(decision), 'accepted');
  assert.equal(writes.length, 2);
  for (const [i, body] of writes.entries()) {
    const { time, ...receipt } = JSON.parse(body);
    assert.ok(Number.isFinite(Date.parse(time)));
    assert.deepEqual(receipt, { key, result: i ? 'accepted' : null });
  }
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.ok(request);
  assert.equal(request.url, 'https://api.telegram.org/bottoken/sendMessage');
  assert.equal(request.method, 'POST');
  assert.equal(timeout.mock.calls[0]?.arguments[0], 10_000);
  assert.deepEqual(await request.json(), {
    chat_id: 'destination',
    message_thread_id: 42,
    text: 'job: late opened\nCheck <queue>',
    disable_notification: true,
  });
});

test('a page is muted, split inside a character or accepted on an ambiguous response', async (t) => {
  setup(t);
  t.mock.method(S3Client.prototype, 'send', async () => ({}));
  const deliver = await telegram();
  assert.ok(deliver);
  for (const response of [Response.json({ ok: false }), Response.json({ ok: true }, { status: 503 })]) {
    const send = t.mock.method(globalThis, 'fetch', async () => response);
    const action = '😀'.repeat(4096);
    assert.equal(
      await deliver({ ...decision, source_id: String(response.status), delivery: 'telegram_page', action }),
      'unknown',
    );
    const body = JSON.parse(String(send.mock.calls[0]?.arguments[1]?.body));
    assert.equal(body.disable_notification, false);
    assert.equal(body.message_thread_id, undefined);
    const prefix = 'job: late opened\n';
    assert.equal(body.text, `${prefix}${'😀'.repeat(4096 - prefix.length)}`);
    send.mock.restore();
  }
});

test('an unreadable claim allows a second send or hides a failed reservation', async (t) => {
  const { requests } = setup(t);
  const deliver = await telegram();
  assert.ok(deliver);
  let status = 412;
  t.mock.method(S3Client.prototype, 'send', async (command: PutObjectCommand | GetObjectCommand) => {
    if (command instanceof GetObjectCommand) throw new Error('private');
    throw Object.assign(new Error('private'), { $metadata: { httpStatusCode: status } });
  });
  assert.equal(await deliver(decision), 'unknown');
  status = 403;
  await assert.rejects(deliver(decision), { constructor: RunError, message: 'could not claim receipt' });
  assert.equal(requests.length, 0);
});

test('partial settings or an empty parameter enable delivery or expose its name', async (t) => {
  const { values } = setup(t);
  for (const path of ['', 'bucket', '/prefix', 'bucket/']) {
    process.env.ALERT_SORTER_RECEIPTS = path;
    await assert.rejects(telegram(), RunError);
  }
  process.env.ALERT_SORTER_RECEIPTS = 'bucket/prefix';
  delete process.env.CHAT_ID_PARAM;
  await assert.rejects(telegram(), RunError);
  process.env.CHAT_ID_PARAM = 'private';
  values.private = '  ';
  await assert.rejects(telegram(), { constructor: RunError, message: 'empty delivery parameter' });
});
