import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SECRET_READ_DENIES, materializeClaude, materializeCodex, redactArgv, runPaths } from '../src/index';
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
              { path: 'ref/sample.bin', content: 'AID/', encoding: 'base64' },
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
    expect(readFileSync(join(cwd, '.claude/skills/factory-house-testing/ref/sample.bin'))).toEqual(
      Buffer.from([0, 128, 255]),
    );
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

  it('gives Codex the whole skill folders too, hidden from git (decision 0026)', async () => {
    const cwd = gitRepo();
    const skills = [
      {
        name: 'house-testing',
        sha256: 'abc',
        files: [
          { path: 'SKILL.md', content: '# Testing' },
          { path: 'ref/x.md', content: 'more' },
        ],
      },
    ];
    const req = request(cwd, { role: role({ harness: 'codex', skills }) });
    const opts = { operatorAuthPath: join(tmp(), 'none.json'), operator: { codexHome: tmp() } };
    await materializeCodex(req, runPaths(tmp(), 'r1'), async () => '', opts);
    expect(readFileSync(join(cwd, '.codex/skills/factory-house-testing/ref/x.md'), 'utf8')).toBe('more');
    expect(execFileSync('git', ['status', '--porcelain'], { cwd }).toString()).toBe('');
    // A resumed session gets no prompt header, but the files it was pointed to are written again.
    rmSync(join(cwd, '.codex'), { recursive: true });
    await materializeCodex({ ...req, resumeSessionId: 's1' }, runPaths(tmp(), 'r2'), async () => '', opts);
    expect(existsSync(join(cwd, '.codex/skills/factory-house-testing/SKILL.md'))).toBe(true);
  });

  it('repeats the role prompt, rules and a skill index when Codex resumes (decision 0027)', async () => {
    const cwd = gitRepo();
    const skills = [
      {
        name: 'a11y-checks',
        sha256: '',
        files: [
          {
            path: 'SKILL.md',
            content: '---\nname: a11y-checks\ndescription: Accessibility rules\n---\n\nBODY',
          },
        ],
      },
    ];
    const req = request(cwd, {
      prompt: '# Task fe: Page',
      resumeSessionId: 's1',
      role: role({ harness: 'codex', skills, tools: { allow: [], deny: ['Bash(curl:*)'] } }),
    });
    const paths = runPaths(tmp(), 'r1');
    await materializeCodex(req, paths, async () => '', {
      operatorAuthPath: join(tmp(), 'none.json'),
      operator: { codexHome: tmp() },
    });
    const prompt = readFileSync(paths.promptPath, 'utf8');
    // Docs/decisions/0072: the factory's norms, then the role's prompt.
    expect(prompt.startsWith('# Working in the software factory')).toBe(true);
    expect(prompt).toContain('# Your role\n\nYou are the backend developer.');
    expect(prompt).toContain('- Do not run `curl` (with any arguments)');
    expect(prompt).toContain(
      '- a11y-checks (Accessibility rules): .codex/skills/factory-a11y-checks/SKILL.md',
    );
    expect(prompt).not.toContain('BODY');
    expect(prompt.endsWith('---\n\n# Task fe: Page')).toBe(true);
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

  it('hides GitHub logins that were not passed through the agent environment', () => {
    expect(redactArgv([`gho_${'a'.repeat(36)}`, `github_pat_${'b'.repeat(60)}`, 'ghp_example'], [])).toEqual([
      '***',
      '***',
      'ghp_example',
    ]);
  });
});
