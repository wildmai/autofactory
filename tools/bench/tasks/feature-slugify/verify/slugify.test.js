import assert from 'node:assert/strict';
import { test } from 'node:test';
import { capitalize, slugify, truncate } from '../src/strings.js';

test('slugify follows the rules in the issue', () => {
  assert.equal(slugify('Hello, World!'), 'hello-world');
  assert.equal(slugify('  Rock & Roll  '), 'rock-roll');
  assert.equal(slugify('Crème Brûlée'), 'creme-brulee');
  assert.equal(slugify('a--b__c'), 'a-b-c');
  assert.equal(slugify('Version 2.0'), 'version-2-0');
  assert.equal(slugify('!!!'), '');
  assert.equal(slugify(''), '');
});

test('the other helpers still work', () => {
  assert.equal(capitalize('hi'), 'Hi');
  assert.equal(truncate('hello world', 5), 'hello…');
});
