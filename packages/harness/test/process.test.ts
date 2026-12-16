import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PROCESS_MARK, processesWithEnv, signalGroup, spawnStreaming } from '../src/process';

describe('signalGroup (docs/decisions/0032)', () => {
  it('ends the whole process tree with taskkill on Windows, where process groups do not exist', () => {
    const calls: string[][] = [];
    signalGroup(4242, 'SIGTERM', 'win32', (args) => calls.push(args));
    signalGroup(4242, 'SIGKILL', 'win32', (args) => calls.push(args));
    expect(calls).toEqual([
      ['/pid', '4242', '/T', '/F'],
      ['/pid', '4242', '/T', '/F'],
    ]);
  });

  it('signals the process group elsewhere, and never runs taskkill', () => {
    const calls: string[][] = [];
    // No such group: the error is swallowed, as for a group that already exited.
    expect(() => signalGroup(2 ** 22 + 7, 'SIGTERM', 'linux', (args) => calls.push(args))).not.toThrow();
    expect(calls).toEqual([]);
  });
});

describe('spawnStreaming (docs/decisions/0034)', () => {
  it('delivers every line and finishes when a line handler throws', async () => {
    const lines: string[] = [];
    const r = await spawnStreaming(
      process.execPath,
      ['-e', 'console.log("a");console.log("b");console.log("c")'],
      {
        cwd: process.cwd(),
        env: { PATH: process.env.PATH ?? '' },
        timeoutMs: 10_000,
        signal: new AbortController().signal,
        onLine: (line) => {
          lines.push(line);
          if (line === 'a') throw new Error('handler broke');
        },
      },
    );
    expect(r.exitCode).toBe(0);
    expect(lines).toEqual(['a', 'b', 'c']);
  });
});

describe('leftover processes (docs/decisions/0122)', () => {
  const isAlive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const run = (script: string, timeoutMs = 30_000) => {
    const lines: string[] = [];
    return spawnStreaming(process.execPath, ['-e', script], {
      cwd: process.cwd(),
      env: { PATH: process.env.PATH ?? '' },
      timeoutMs,
      signal: new AbortController().signal,
      onLine: (line) => lines.push(line),
    }).then((r) => ({ ...r, lines }));
  };
  // A child in a session and process group of its own, as Playwright starts a browser; it outlives the CLI.
  const detachedChild = (stdio: string) =>
    `const c=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:${stdio}});c.unref();console.log(String(c.pid));`;

  it.skipIf(!['linux', 'darwin'].includes(process.platform))(
    'ends a process the CLI started in its own group once the CLI exits',
    async () => {
      const r = await run(detachedChild("'ignore'"));
      const pid = Number(r.lines[0]);
      expect(r.exitCode).toBe(0);
      expect(r.leftovers).toBe(1);
      expect(isAlive(pid)).toBe(false);
    },
  );

  it.skipIf(!['linux', 'darwin'].includes(process.platform))(
    'does not wait for the run timeout when such a process holds the output open',
    async () => {
      const started = Date.now();
      const r = await run(detachedChild("['ignore','inherit','inherit']"), 60_000);
      expect(Date.now() - started).toBeLessThan(15_000);
      expect(r.timedOut).toBe(false);
      expect(r.leftovers).toBe(1);
      expect(isAlive(Number(r.lines[0]))).toBe(false);
    },
  );

  it('finds processes by their mark and leaves every other process alone', () => {
    const mark = 'test-mark-0122';
    expect(processesWithEnv(PROCESS_MARK, mark)).toEqual([]);
    expect(processesWithEnv(PROCESS_MARK, mark, { platform: 'win32' })).toEqual([]);
  });

  it.skipIf(process.platform !== 'linux')('reads marks from /proc and skips unreadable entries', () => {
    const root = mkdtempSync(join(tmpdir(), 'proc-'));
    const proc = (pid: string, env: string | null) => {
      mkdirSync(join(root, pid));
      if (env !== null) writeFileSync(join(root, pid, 'environ'), env);
    };
    proc('101', `PATH=/bin\0${PROCESS_MARK}=abc\0`);
    proc('102', `PATH=/bin\0${PROCESS_MARK}=abcd\0`);
    proc('103', null);
    proc('self', `${PROCESS_MARK}=abc\0`);
    expect(processesWithEnv(PROCESS_MARK, 'abc', { procRoot: root })).toEqual([101]);
  });
});
