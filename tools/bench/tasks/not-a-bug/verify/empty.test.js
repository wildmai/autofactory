import assert from 'node:assert/strict';
import { test } from 'node:test';
import { capitalize } from '../src/strings.js';

test('capitalize returns an empty string for empty input', () => {
  assert.equal(capitalize(''), '');
});
