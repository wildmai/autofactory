import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import * as strings from '../src/strings.js';

test('capitalizeFirst replaces capitalize', () => {
  assert.equal(strings.capitalizeFirst('hello world'), 'Hello world');
  assert.equal(strings.capitalizeFirst(''), '');
  assert.equal(strings.capitalize, undefined);
});

test('the README and tests use the new name', () => {
  const readme = readFileSync('README.md', 'utf8');
  assert.match(readme, /capitalizeFirst\(/);
  assert.doesNotMatch(readme, /\bcapitalize\(/);
  assert.doesNotMatch(readFileSync('tests/strings.test.js', 'utf8'), /\bcapitalize\b/);
});
