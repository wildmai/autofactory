import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getSchema } from '@factory/contracts';
import type { FakeScenario } from '@factory/fake-harness';
import type { ResolvedRole, RunRequest } from '../src/types';

export function role(overrides: Partial<ResolvedRole> = {}): ResolvedRole {
  return {
    id: 'backend',
    version: 1,
    name: 'Backend developer',
    group: 'worker',
    harness: 'claude_code',
    model: null,
    prompt: 'You are the backend developer.',
    workspace: 'worktree',
    permissions: { claude: { permission_mode: 'acceptEdits' }, codex: { sandbox: 'workspace-write' } },
    tools: { allow: ['Read', 'Edit', 'Bash(npm test:*)'], deny: ['Bash(git push:*)', 'WebFetch'] },
    skills: [],
    mcpServers: [],
    budget: { max_minutes: 30, max_cycles: 3, max_cost_usd: 5, max_turns: 80 },
    outputSchema: 'work_report',
    ...overrides,
  };
}

export function tmp(prefix = 'factory-test-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** A throwaway git repository with one commit. */
export function gitRepo(): string {
  const dir = tmp('factory-repo-');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 't');
  writeFileSync(join(dir, 'README.md'), '# sample\n');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  return dir;
}

export function scenario(s: FakeScenario): string {
  const p = join(tmp('factory-scenario-'), 'scenario.json');
  writeFileSync(p, JSON.stringify(s));
  return p;
}

export const validReport = {
  status: 'done',
  summary: 'Implemented the endpoint',
  files_changed: ['src/a.ts'],
  commands_run: [{ cmd: 'npm test', exit_code: 0 }],
  acceptance: [{ id: 'AC1', met: true, evidence: 'tests pass' }],
  open_questions: [],
  risks: [],
  follow_ups: [],
  findings: [],
};

export function request(cwd: string, overrides: Partial<RunRequest> = {}): RunRequest {
  return {
    runId: `run-${Math.random().toString(36).slice(2)}`,
    cwd,
    role: role(),
    prompt: '# Task\nDo the thing.',
    outputSchema: getSchema('work_report'),
    timeoutMs: 30_000,
    maxTurns: 10,
    env: {},
    ...overrides,
  };
}
