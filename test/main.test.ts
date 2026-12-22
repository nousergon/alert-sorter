import assert from 'node:assert/strict';
import { test } from 'node:test';
import { main } from '../src/main.ts';

test('one line is logged for the key step', async () => {
  const lines: unknown[] = [];
  await main(['one'], (event, fields) => lines.push({ event, ...fields }));
  assert.deepEqual(lines, [{ event: 'hello', args: 1 }]);
});
