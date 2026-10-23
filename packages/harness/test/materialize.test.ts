import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SECRET_READ_DENIES, materializeClaude, redactArgv, runPaths } from '../src/index';
import { gitRepo, request, role, tmp } from './helpers';

describe('materializeClaude', () => {
  it('writes run files, copies skills and hides them from git', async () => {
    const cwd = gitRepo();
    const paths = runPaths(tmp(), 'r1');
    const req = request(cwd, {
      role: role({
        skills: [
          {
            name: 'house-testing',
            sha256: 'abc',
            files: [
              { path: 'SKILL.md', content: '# Testing' },
              { path: 'ref/x.md', content: 'x' },
            ],
          },
        ],
        mcpServers: [
          { name: 'pg', command: 'pg-mcp', args: ['--ro'], env: { PGPASSWORD: 'secret:pg', MODE: 'ro' } },
        ],
      }),
    });
    await materializeClaude(req, paths, async (n) => `resolved-${n}`);
    expect(readFileSync(join(cwd, '.claude/skills/factory-house-testing/SKILL.md'), 'utf8')).toBe(
      '# Testing',
    );
    expect(existsSync(join(cwd, '.claude/skills/factory-house-testing/ref/x.md'))).toBe(true);
    expect(execFileSync('git', ['status', '--porcelain'], { cwd }).toString()).toBe('');
    const mcp = JSON.parse(readFileSync(paths.mcpPath, 'utf8'));
    expect(mcp.mcpServers.pg).toEqual({
      command: 'pg-mcp',
      args: ['--ro'],
      env: { PGPASSWORD: 'resolved-pg', MODE: 'ro' },
    });
    expect(JSON.parse(readFileSync(paths.settingsPath, 'utf8')).permissions.deny).toEqual(SECRET_READ_DENIES);
    expect(JSON.parse(readFileSync(paths.schemaPath, 'utf8')).title).toBe('WorkReport');
  });

  it('works in a git worktree (exclude goes to the common dir)', async () => {
    const repo = gitRepo();
    const wt = join(tmp(), 'wt');
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'factory/x', wt], { cwd: repo });
    await materializeClaude(
      request(wt, {
        role: role({ skills: [{ name: 's', sha256: '', files: [{ path: 'SKILL.md', content: 'x' }] }] }),
      }),
      runPaths(tmp(), 'r2'),
      async () => '',
    );
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: wt }).toString()).toBe('');
  });

  it('rejects skill paths that escape the skill folder', async () => {
    const req = request(gitRepo(), {
      role: role({ skills: [{ name: 's', sha256: '', files: [{ path: '../../evil', content: 'x' }] }] }),
    });
    await expect(materializeClaude(req, runPaths(tmp(), 'r3'), async () => '')).rejects.toThrow(/escapes/);
  });
});

describe('redactArgv', () => {
  it('hides secret values and truncates long blobs', () => {
    const out = redactArgv(['--key', 'sk-abcdef123', 'x'.repeat(600)], ['sk-abcdef123']);
    expect(out[1]).toBe('***');
    expect(out[2]!.length).toBeLessThan(200);
  });
});
