import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { BENCH_LABEL, FakeHost, GithubHost, githubSlug } from '../src/host';
import { REPO_ROOT, projectConfig, scaledConfig } from '../src/runner';
import { loadTask } from '../src/tasks';

const role = (dir: string, id: string) =>
  parse(readFileSync(join(dir, 'roles', id, 'role.yaml'), 'utf8')) as {
    budget: { max_cost_usd: number; max_minutes: number };
  };

describe('bench runner setup (docs/decisions/0043)', () => {
  it("scales every role's cost and minute caps in a copy of config/, keeping the rest", () => {
    const out = mkdtempSync(join(tmpdir(), 'bench-cfg-'));
    const dir = scaledConfig(join(REPO_ROOT, 'config'), out, 3);
    const seed = role(join(REPO_ROOT, 'config'), 'backend');
    const scaled = role(dir, 'backend');
    expect(scaled.budget.max_cost_usd).toBeCloseTo(seed.budget.max_cost_usd * 3);
    expect(scaled.budget.max_minutes).toBe(seed.budget.max_minutes * 3);
    expect(Object.keys(scaled.budget).sort()).toEqual(Object.keys(seed.budget).sort());
    // Comments survive, so the copy still reads like the seed.
    expect(readFileSync(join(dir, 'roles', 'backend', 'role.yaml'), 'utf8')).toContain('# The common tools');
    // The source is untouched.
    expect(role(join(REPO_ROOT, 'config'), 'backend')).toEqual(seed);
  });

  it('runs every role on the chosen Claude model, with Codex off and the bench budget', () => {
    const task = loadTask('bug-paginate');
    const host = new FakeHost(task.repoFiles, task.id);
    const c = projectConfig(task, host, {
      model: 'claude-haiku-4-5',
      outDir: '/tmp/x',
      itemBudgetUsd: 12,
      projectOverrides: { policies: { checker: false } },
    });
    expect(c.harnesses.claude_code).toMatchObject({ model: 'claude-haiku-4-5', slots: 2 });
    expect(c.harnesses.codex.slots).toBe(0);
    expect(c.budgets.per_work_item_usd).toBe(12);
    expect(c.policies).toEqual({
      max_parallel_tasks: 2,
      auto_merge: false,
      watch_default_branch: false,
      checker: false,
    });
    expect(c.checks.test).toBe("node --test 'tests/*.test.js'");
    expect(c.bindings).toEqual({ github: { owner: 'bench', repo: task.id }, repo_url: host.remote() });
    expect(c).not.toHaveProperty('triggers');
    host.cleanup();
  });

  it('on GitHub binds the real repository with its own trigger label and never auto-merges (0047)', () => {
    const host = new GithubHost({ owner: '189-sketch', repo: 'wildcode', token: 't' });
    const c = projectConfig(loadTask('bug-paginate'), host, {
      model: null,
      outDir: '/tmp/x',
      projectOverrides: { policies: { auto_merge: true } },
    });
    expect(c.bindings).toEqual({ github: { owner: '189-sketch', repo: 'wildcode' } });
    expect(c.triggers).toEqual({ label: BENCH_LABEL });
    expect(c.policies.auto_merge).toBe(false);
    expect(BENCH_LABEL).not.toBe('factory');
    expect(host.remote()).toBe('https://github.com/189-sketch/wildcode.git');
    expect(host.bindingToken()).toBe('t');
  });

  it('reads owner/repo from a github.com clone URL', () => {
    expect(githubSlug('https://github.com/189-sketch/wildcode')).toBe('189-sketch/wildcode');
    expect(githubSlug('https://github.com/189-sketch/wildcode.git')).toBe('189-sketch/wildcode');
    expect(githubSlug('https://gitlab.com/a/b')).toBeNull();
    expect(githubSlug('/tmp/remote.git')).toBeNull();
  });
});
