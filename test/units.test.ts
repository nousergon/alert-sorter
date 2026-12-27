import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readUnits } from '../src/units.ts';

test('a failed run with only systemd messages has no log of its own; one unit entry keeps both lines', () => {
  const journal = (entries: unknown[]) => {
    const path = join(mkdtempSync(join(tmpdir(), 'units-')), 'journal.json');
    writeFileSync(path, entries.map((entry) => JSON.stringify(entry)).join('\n'));
    return path;
  };
  const systemd = {
    UNIT: 'tidy-job.service',
    MESSAGE: "tidy-job.service: Failed with result 'exit-code'.",
  };
  const own = { MESSAGE: 'tidy-job: cannot open ledger' };
  assert.equal(readUnits(journal([systemd])), undefined);
  assert.deepEqual(readUnits(journal([systemd, own])), [systemd.MESSAGE, own.MESSAGE]);
});
