import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withRetry } from '../src/retry.js';

test('withRetry retries until success', async () => {
  let calls = 0;
  const v = await withRetry(async () => {
    calls += 1;
    if (calls < 3) throw new Error('flaky');
    return 'ok';
  }, { retries: 3 });
  assert.equal(v, 'ok');
  assert.equal(calls, 3);
});
