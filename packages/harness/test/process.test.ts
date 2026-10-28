import { describe, expect, it } from 'vitest';
import { signalGroup, spawnStreaming } from '../src/process';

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
