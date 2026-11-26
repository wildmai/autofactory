#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2));
