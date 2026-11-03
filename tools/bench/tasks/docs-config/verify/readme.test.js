import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const readme = readFileSync('README.md', 'utf8');
const section = readme.split(/^## Configuration\s*$/m)[1]?.split(/^## /m)[0] ?? '';

test('the README has a Configuration section naming every variable and its default', () => {
  assert.ok(section, 'no "## Configuration" section');
  assert.match(section, /TEXTKIT_RETRIES/);
  assert.match(section, /\b3\b/);
  assert.match(section, /TEXTKIT_TIMEOUT_MS/);
  assert.match(section, /5000|5,000|5 000/);
});
