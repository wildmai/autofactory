import assert from 'node:assert/strict';
import { test } from 'node:test';
import { truncate } from '../src/strings.js';

test('truncate cuts at a word boundary', () => {
  assert.equal(truncate('hello world', 8), 'hello…');
  assert.equal(truncate('hello brave new world', 15), 'hello brave new…');
  assert.equal(truncate('hello  world', 7), 'hello…');
});

test('truncate cuts a long first word and keeps short text', () => {
  assert.equal(truncate('extraordinary', 5), 'extra…');
  assert.equal(truncate('short', 5), 'short');
  assert.equal(truncate('hi', 5), 'hi');
});
