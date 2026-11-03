import assert from 'node:assert/strict';
import { test } from 'node:test';
import { paginate } from '../src/paginate.js';

test('paginate counts pages', () => {
  const items = Array.from({ length: 25 }, (_, i) => i + 1);
  assert.equal(paginate(items, 1, 10).pages, 3);
});
