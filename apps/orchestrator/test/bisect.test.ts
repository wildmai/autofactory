import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceManager } from '@factory/workspace';
import { bareRemote } from '@factory/workspace/testing';
import { describe, expect, it } from 'vitest';
import { bisectCheck, firstBadMerge, mergedTaskKey } from '../src/jobs/bisect';

describe('firstBadMerge (docs/decisions/0029)', () => {
  it.each([
    [5, 0],
    [5, 3],
    [5, 4],
    [5, 5],
    [1, 0],
    [0, 0],
  ])('finds the first bad of %i merges at %i in about log2 probes', async (n, bad) => {
    const probed: number[] = [];
    const at = await firstBadMerge(n, async (i) => {
      probed.push(i);
      return i >= bad;
    });
    expect(at).toBe(bad);
    expect(probed.length).toBeLessThanOrEqual(Math.ceil(Math.log2(n + 1)));
  });

  it('reads the task key from a merge subject', () => {
    expect(mergedTaskKey('factory: merge be for GH #7')).toBe('be');
    expect(mergedTaskKey('Merge branch main')).toBeNull();
  });
});

describe('bisectCheck on a scripted history', () => {
  const setup = async (key: string, tasks: Array<[string, Record<string, string>]>) => {
    const ws = new WorkspaceManager({
      factoryHome: mkdtempSync(join(tmpdir(), 'fh-')),
      projectSlug: 'demo',
      remoteUrl: bareRemote(),
      defaultBranch: 'main',
    });
    for (const [taskKey, files] of tasks) {
      const t = await ws.ensureTaskWorktree(key, taskKey);
      for (const [f, text] of Object.entries(files)) writeFileSync(join(t.path, f), text);
      await ws.commitAll(t.path, taskKey);
      expect((await ws.mergeTask(key, taskKey, `factory: merge ${taskKey} for ${key}`)).ok).toBe(true);
    }
    return { ws, checkout: await ws.integrationCheckout(key) };
  };
  const logDir = () => mkdtempSync(join(tmpdir(), 'bisect-'));

  it('places the failure on the merge that broke it', async () => {
    const { ws, checkout } = await setup('GH #1', [
      ['a', { 'a.txt': 'a' }],
      ['b', { 'broken.txt': 'x' }],
      ['c', { 'c.txt': 'c' }],
    ]);
    const r = await bisectCheck({
      ws,
      externalKey: 'GH #1',
      baseRef: 'origin/main',
      check: {
        name: 'test',
        command: `node -e "process.exit(require('node:fs').existsSync('broken.txt')?1:0)"`,
        required: true,
      },
      checkout,
      logDir: logDir(),
    });
    expect(r).toMatchObject({ kind: 'placed', taskKey: 'b' });
    // The rerun, the base, then at most two probes over three merges.
    expect(r.kind === 'placed' && r.probes).toBeLessThanOrEqual(4);
  });

  it('says so when the check already fails at the base', async () => {
    const { ws, checkout } = await setup('GH #2', [['a', { 'a.txt': 'a' }]]);
    const r = await bisectCheck({
      ws,
      externalKey: 'GH #2',
      baseRef: 'origin/main',
      check: {
        name: 'test',
        command: `node -e "process.exit(require('node:fs').existsSync('nowhere.txt')?0:1)"`,
        required: true,
      },
      checkout,
      logDir: logDir(),
    });
    expect(r.kind).toBe('broken_base');
  });

  it('calls a check that passes when run again flaky', async () => {
    const { ws, checkout } = await setup('GH #3', [['a', { 'a.txt': 'a' }]]);
    const marker = join(mkdtempSync(join(tmpdir(), 'flaky-')), 'passed-once');
    writeFileSync(marker, '');
    const r = await bisectCheck({
      ws,
      externalKey: 'GH #3',
      baseRef: 'origin/main',
      check: {
        name: 'test',
        command: `node -e "process.exit(require('node:fs').existsSync(process.argv[1])?0:1)" "${marker}"`,
        required: true,
      },
      checkout,
      logDir: logDir(),
    });
    expect(r.kind).toBe('flaky');
  });
});
