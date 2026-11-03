#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { countChars, countLines, countWords } from './count.js';

const usage = 'usage: node src/cli.js count [--json] <file>';

export function main(argv) {
  const [command, ...rest] = argv;
  const json = rest.includes('--json');
  const file = rest.find((a) => a !== '--json');
  if (command !== 'count' || !file) {
    console.error(usage);
    return 2;
  }
  const text = readFileSync(file, 'utf8');
  if (json) {
    console.log(JSON.stringify({ words: countWords(text), lines: countLines(text), chars: countChars(text) }));
  } else {
    console.log(String(countWords(text)));
  }
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exitCode = main(process.argv.slice(2));
