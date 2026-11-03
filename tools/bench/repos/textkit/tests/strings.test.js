import assert from 'node:assert/strict';
import { test } from 'node:test';
import { capitalize, truncate } from '../src/strings.js';

test('capitalize upper-cases the first letter', () => {
  assert.equal(capitalize('hello'), 'Hello');
  assert.equal(capitalize(''), '');
});

test('truncate keeps short text and cuts long text', () => {
  assert.equal(truncate('hi', 5), 'hi');
  assert.equal(truncate('hello world', 5), 'hello…');
});
