import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { REPO_ROOT, projectConfig, scaledConfig } from '../src/runner';
import { loadTask } from '../src/tasks';

const role = (dir: string, id: string) =>
  parse(readFileSync(join(dir, 'roles', id, 'role.yaml'), 'utf8')) as {
    budget: { max_cost_usd: number; max_minutes: number; max_turns: number };
  };

describe('bench runner setup (docs/decisions/0043)', () => {
  it("scales every role's cost and minute caps in a copy of config/, keeping the rest", () => {
    const out = mkdtempSync(join(tmpdir(), 'bench-cfg-'));
    const dir = scaledConfig(join(REPO_ROOT, 'config'), out, 3);
    const seed = role(join(REPO_ROOT, 'config'), 'backend');
    const scaled = role(dir, 'backend');
    expect(scaled.budget.max_cost_usd).toBeCloseTo(seed.budget.max_cost_usd * 3);
    expect(scaled.budget.max_minutes).toBe(seed.budget.max_minutes * 3);
    expect(scaled.budget.max_turns).toBe(seed.budget.max_turns);
    // Comments survive, so the copy still reads like the seed.
    expect(readFileSync(join(dir, 'roles', 'backend', 'role.yaml'), 'utf8')).toContain('# The common tools');
    // The source is untouched.
    expect(role(join(REPO_ROOT, 'config'), 'backend')).toEqual(seed);
  });

  it('runs every role on the chosen Claude model, with Codex off and the bench budget', () => {
    const c = projectConfig(loadTask('bug-paginate'), '/tmp/remote.git', {
      model: 'claude-haiku-4-5',
      outDir: '/tmp/x',
      itemBudgetUsd: 12,
      projectOverrides: { policies: { checker: false } },
    });
    expect(c.harnesses.claude_code).toMatchObject({ model: 'claude-haiku-4-5', slots: 2 });
    expect(c.harnesses.codex.slots).toBe(0);
    expect(c.budgets.per_work_item_usd).toBe(12);
    expect(c.policies).toEqual({ max_parallel_tasks: 2, checker: false });
    expect(c.checks.test).toBe("node --test 'tests/*.test.js'");
  });
});
