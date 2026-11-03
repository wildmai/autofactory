import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'textkit-'));
const file = join(dir, 'notes.txt');
writeFileSync(file, 'héllo wörld\nsecond line here\n');
const empty = join(dir, 'empty.txt');
writeFileSync(empty, '');
const run = (...args) => execFileSync(process.execPath, ['src/cli.js', ...args], { encoding: 'utf8' }).trim();

test('plain output is unchanged', () => {
  assert.equal(run('count', file), '5');
});

test('--json prints words, lines and characters', () => {
  assert.deepEqual(JSON.parse(run('count', '--json', file)), { words: 5, lines: 2, chars: 29 });
  assert.deepEqual(JSON.parse(run('count', file, '--json')), { words: 5, lines: 2, chars: 29 });
  assert.deepEqual(JSON.parse(run('count', '--json', empty)), { words: 0, lines: 0, chars: 0 });
});
