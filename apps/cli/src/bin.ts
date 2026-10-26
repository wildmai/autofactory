#!/usr/bin/env node
import { main } from './main';

main(process.argv.slice(2)).then(
  (code) => {
    // -1: `start` keeps running until a signal.
    if (code >= 0) process.exit(code);
  },
  (err) => {
    process.stderr.write(`factory: ${(err as Error).message}\n`);
    process.exit(1);
  },
);
