import { describe, expect, it } from 'vitest';
import { signalGroup } from '../src/process';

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
