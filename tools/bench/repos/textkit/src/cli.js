#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { countWords } from './count.js';

const usage = 'usage: node src/cli.js count <file>';

export function main(argv) {
  const [command, file] = argv;
  if (command !== 'count' || !file) {
    console.error(usage);
    return 2;
  }
  const text = readFileSync(file, 'utf8');
  console.log(String(countWords(text)));
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exitCode = main(process.argv.slice(2));
