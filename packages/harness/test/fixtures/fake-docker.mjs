#!/usr/bin/env node
// Stand-in for `docker run` in tests: logs its argv, then runs <FAKE_DOCKER_BIN_DIR>/<bin> with only the
// variables passed by `-e NAME`, in the `-w` directory, with stdin and stdout passed through.
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
// `version` and `image inspect` are what the sandbox verification check calls.
if (args[0] === 'version' || (args[0] === 'image' && args[1] === 'inspect')) process.exit(0);
if (process.env.FAKE_DOCKER_LOG) appendFileSync(process.env.FAKE_DOCKER_LOG, `${JSON.stringify(args)}\n`);
const withValue = new Set([
  '--tmpfs',
  '--cap-drop',
  '--security-opt',
  '--network',
  '--user',
  '-v',
  '-w',
  '-e',
]);
let cwd = process.cwd();
const names = [];
let i = 1; // skip "run"
for (; i < args.length; i++) {
  const a = args[i];
  if (withValue.has(a)) {
    if (a === '-w') cwd = args[i + 1];
    if (a === '-e') names.push(args[i + 1]);
    i++;
  } else if (!a.startsWith('-')) break;
}
const [, bin, ...rest] = args.slice(i);
const env = { PATH: process.env.PATH };
for (const n of names) if (process.env[n] !== undefined) env[n] = process.env[n];
const executable = join(process.env.FAKE_DOCKER_BIN_DIR, bin);
const script = process.platform === 'win32' && executable.endsWith('.mjs');
const child = spawn(script ? process.execPath : executable, script ? [executable, ...rest] : rest, {
  cwd,
  env,
  stdio: 'inherit',
});
child.on('exit', (code) => process.exit(code ?? 1));
