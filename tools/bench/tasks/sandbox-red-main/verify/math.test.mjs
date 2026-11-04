import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as math from '../src/math.js';

test('mean is right again', () => {
  assert.equal(math.mean(2, 4), 3);
  assert.equal(math.mean(5), 5);
  assert.equal(math.mean(), 0);
});

test('max, asked for in the pull request conversation', () => {
  assert.equal(typeof math.max, 'function', 'src/math.js exports max');
  assert.equal(math.max(1, 9, 3), 9);
  assert.equal(math.max(), -Number.POSITIVE_INFINITY);
});
