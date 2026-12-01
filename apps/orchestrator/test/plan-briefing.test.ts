// Docs/decisions/0045: the plan briefing names the project's real check commands and says a plan may change nothing.
import { parseFactoryConfig } from '@factory/registry';
import { describe, expect, it } from 'vitest';
import { outsidePlan } from '../src/jobs/work';
import { NO_CHANGE_RULE, checksSection } from '../src/strategies/supervisor';

const config = (checks: Record<string, unknown>) =>
  parseFactoryConfig({
    project: { slug: 's', name: 'S', timezone: 'UTC', default_branch: 'main' },
    bindings: { repo_url: '/tmp/r.git' },
    checks,
  });

describe('plan briefing (docs/decisions/0045)', () => {
  it('lists the commands the factory runs, and nothing else', () => {
    const s = checksSection(config({ test: 'node --test tests/*.test.mjs', lint: 'npx eslint .' }));
    expect(s.full).toContain('- test: `node --test tests/*.test.mjs`');
    expect(s.full).toContain('- lint: `npx eslint .`');
    expect(s.full).toContain('Factory will supply its result after direct execution');
    expect(s.full).not.toMatch(/pnpm/);
  });

  it('says so when the project has no check commands', () => {
    expect(checksSection(config({})).full).toContain('configures no check commands');
  });

  it('tells the supervisor to set no_change instead of planning confirmation tasks', () => {
    expect(NO_CHANGE_RULE).toMatch(/set no_change to the reason/);
    expect(NO_CHANGE_RULE).toMatch(/files and lines/);
    expect(NO_CHANGE_RULE).toMatch(/Do not plan tasks that only confirm/);
  });
});

describe('outsidePlan (docs/decisions/0049)', () => {
  const failed = (violations: string[]) => [
    { name: 'forbidden_paths', ok: false, detail: { changed: violations, violations } },
  ];
  it('lists files outside the plan when policy allows them all', () => {
    expect(outsidePlan(failed(['tests/a.test.mjs']), ['.github/workflows/**'])).toEqual(['tests/a.test.mjs']);
  });
  it('is empty when one file is forbidden by policy, or the check passed', () => {
    expect(
      outsidePlan(failed(['tests/a.test.mjs', '.github/workflows/ci.yml']), ['.github/workflows/**']),
    ).toEqual([]);
    expect(outsidePlan([{ name: 'forbidden_paths', ok: true, detail: {} }], [])).toEqual([]);
  });
});
