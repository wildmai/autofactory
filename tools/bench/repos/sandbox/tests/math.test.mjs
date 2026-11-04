import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mean, sum } from '../src/math.js';

test('sum adds', () => {
  assert.equal(sum(1, 2, 3), 6);
  assert.equal(sum(), 0);
});

test('mean averages', () => {
  assert.equal(mean(2, 4), 3);
  assert.equal(mean(), 0);
});
