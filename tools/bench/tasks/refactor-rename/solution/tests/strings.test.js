import assert from 'node:assert/strict';
import { test } from 'node:test';
import { capitalizeFirst, truncate } from '../src/strings.js';

test('capitalizeFirst upper-cases the first letter', () => {
  assert.equal(capitalizeFirst('hello'), 'Hello');
  assert.equal(capitalizeFirst(''), '');
});

test('truncate keeps short text and cuts long text', () => {
  assert.equal(truncate('hi', 5), 'hi');
  assert.equal(truncate('hello world', 5), 'hello…');
});
