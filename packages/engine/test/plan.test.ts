import { join } from 'node:path';
import type { Plan } from '@factory/contracts';
import { loadPlaybooks } from '@factory/registry';
import { describe, expect, it } from 'vitest';
import {
  type PlanValidationContext,
  criticalPathMinutes,
  dueDate,
  globsOverlap,
  reproduceTaskKeys,
  validatePlan,
  widenNeededPaths,
} from '../src/plan';

// These cases verify explicitly required workflows, independently of the advisory seed strategy.
const playbooks = new Map(
  [...loadPlaybooks(join(__dirname, '../../../config'))].map(([kind, pb]) => [
    kind,
    { ...pb, enforcement: 'required' as const },
  ]),
);
type T = Plan['tasks'][number];
const task = (key: string, role: string, over: Partial<T> = {}): T => ({
  key,
  title: key,
  role,
  harness: null,
  goal: 'g',
  depends_on: [],
  allowed_paths: [`${key}/**`],
  acceptance: [{ id: 'AC1', text: 't', verify: 'test' }],
  estimate_minutes: 30,
  ...over,
});
const plan = (tasks: T[]): Plan => ({
  summary: 's',
  assumptions: [],
  tasks,
  risks: [],
  no_change: null,
  investigate: null,
  needs_human_approval: false,
});
const ctx = (over: Partial<PlanValidationContext> = {}): PlanValidationContext => ({
  roles: new Map(
    ['analyst', 'architect', 'backend', 'frontend', 'tester', 'reviewer', 'deployer'].map((r) => [
      r,
      { writes: r !== 'reviewer' },
    ]),
  ),
  installedHarnesses: new Set(['claude_code']),
  playbook: null,
  readiness: 5,
  budgetMinutes: 480,
  ...over,
});
const featurePlan = () =>
  plan([
    task('api', 'architect', { allowed_paths: ['docs/contracts/**'] }),
    task('be', 'backend', { depends_on: ['api'], allowed_paths: ['src/server/**'] }),
    task('fe', 'frontend', { depends_on: ['api'], allowed_paths: ['src/ui/**'] }),
    task('qa', 'tester', { depends_on: ['be', 'fe'], allowed_paths: ['tests/**'] }),
    task('rv', 'reviewer', { depends_on: ['qa'], allowed_paths: [] }),
  ]);

describe('validatePlan (section 11.1)', () => {
  it('accepts a well-formed feature plan', () => {
    expect(validatePlan(featurePlan(), ctx({ playbook: playbooks.get('feature')! }))).toEqual([]);
  });

  it('rejects repeated keys, unknown dependencies and cycles', () => {
    const errors = validatePlan(
      plan([task('a', 'backend'), task('a', 'backend', { depends_on: ['zz'] })]),
      ctx(),
    );
    expect(errors.join('\n')).toMatch(/"a" repeats/);
    expect(errors.join('\n')).toMatch(/unknown task "zz"/);
    const cyclic = validatePlan(
      plan([task('a', 'backend', { depends_on: ['b'] }), task('b', 'tester', { depends_on: ['a'] })]),
      ctx(),
    );
    expect(cyclic.join('\n')).toMatch(/cycle/);
  });

  it('rejects a role that cannot run on this host (0020)', () => {
    const roles = new Map([
      ['backend', { writes: true }],
      ['deployer', { writes: true, unavailable: 'it runs in a container and docker is not installed' }],
    ]);
    const errors = validatePlan(plan([task('a', 'backend'), task('d', 'deployer')]), { ...ctx(), roles });
    expect(errors).toEqual([
      'Task "d" uses role "deployer", which cannot run here: it runs in a container and docker is not installed.',
    ]);
  });

  it('rejects unknown roles, missing harnesses, empty criteria and writers without paths', () => {
    const errors = validatePlan(
      plan([
        task('a', 'wizard'),
        task('b', 'backend', { harness: 'codex', acceptance: [], allowed_paths: [] }),
      ]),
      ctx(),
    ).join('\n');
    expect(errors).toMatch(/role "wizard"/);
    expect(errors).toMatch(/harness codex/);
    expect(errors).toMatch(/no acceptance criteria/);
    expect(errors).toMatch(/no allowed_paths/);
  });

  it('rejects overlapping paths only for tasks that can run at the same time', () => {
    const parallel = plan([
      task('a', 'backend', { allowed_paths: ['src/**'] }),
      task('b', 'frontend', { allowed_paths: ['src/ui/**'] }),
    ]);
    expect(validatePlan(parallel, ctx()).join()).toMatch(/share paths/);
    const serial = plan([
      task('a', 'backend', { allowed_paths: ['src/**'] }),
      task('b', 'frontend', { depends_on: ['a'], allowed_paths: ['src/ui/**'] }),
    ]);
    expect(validatePlan(serial, ctx())).toEqual([]);
  });

  it('enforces playbook requirements and order rules', () => {
    const noContract = plan([
      task('be', 'backend', { allowed_paths: ['src/server/**'] }),
      task('fe', 'frontend', { allowed_paths: ['src/ui/**'] }),
      task('rv', 'reviewer', { depends_on: ['be', 'fe'], allowed_paths: [] }),
    ]);
    const errors = validatePlan(noContract, ctx({ playbook: playbooks.get('feature')! })).join('\n');
    expect(errors).toMatch(/requires role\(s\): tester/);
    expect(errors).toMatch(/contract_before_parallel/);
    const lowReadiness = validatePlan(
      featurePlan(),
      ctx({ playbook: playbooks.get('feature')!, readiness: 3 }),
    ).join('\n');
    expect(lowReadiness).toMatch(/spec_first/);
  });

  it('keeps spec and contract tasks document-only and protects the artifacts from later writers', () => {
    const p = featurePlan();
    p.tasks.unshift(task('spec', 'analyst', { allowed_paths: ['docs/specs/**', 'src/bootstrap.ts'] }));
    p.tasks.find((t) => t.key === 'api')!.depends_on = ['spec'];
    p.tasks.find((t) => t.key === 'api')!.allowed_paths.push('src/scaffold.ts');
    p.tasks.find((t) => t.key === 'be')!.allowed_paths.push('./docs/contracts/greet.md');
    const errors = validatePlan(p, ctx({ playbook: playbooks.get('feature')! })).join('\n');
    expect(errors).toContain('Move scaffolding and implementation to a dependent developer task.');
    expect(errors).toContain('Specification task "spec" must write under docs/specs/ only.');
    expect(errors).toContain('Task "be" may not change the specification or contract');
  });

  it('bug plans reproduce first', () => {
    const p = plan([
      task('fix', 'backend', { allowed_paths: ['src/**'] }),
      task('repro', 'tester', { depends_on: ['fix'], allowed_paths: ['tests/**'] }),
      task('rv', 'reviewer', { depends_on: ['fix', 'repro'], allowed_paths: [] }),
    ]);
    expect(validatePlan(p, ctx({ playbook: playbooks.get('bug')! })).join()).toMatch(/reproduce_first/);
  });

  it('keeps estimates as observations even above the historical reference', () => {
    expect(
      validatePlan(plan([task('a', 'backend', { estimate_minutes: 400 })]), ctx({ budgetMinutes: 1 })),
    ).toEqual([]);
  });
});

describe('globs, critical path and due dates', () => {
  it('detects overlapping globs', () => {
    expect(globsOverlap('src/**', 'src/ui/**')).toBe(true);
    expect(globsOverlap('src/ui/**', 'src/server/**')).toBe(false);
    expect(globsOverlap('src/a.ts', 'src/b.ts')).toBe(false);
    expect(globsOverlap('**/*.ts', 'docs/**')).toBe(true);
  });

  it('computes the critical path', () => {
    expect(criticalPathMinutes(featurePlan().tasks)).toBe(120);
  });

  it('rounds the due date up to the next working day in the project timezone', () => {
    // Friday 2026-10-23 22:00 UTC is Saturday 07:00 in Tokyo → Monday.
    expect(
      dueDate(
        [{ key: 'a', depends_on: [], estimate_minutes: 20 }],
        new Date('2026-10-23T22:00:00Z'),
        'Asia/Tokyo',
      ),
    ).toBe('2026-10-26');
    // 120 min × 1.5 = 3 h after Thursday 10:00 UTC → Thursday.
    expect(dueDate(featurePlan().tasks, new Date('2026-10-22T10:00:00Z'), 'UTC')).toBe('2026-10-22');
  });
});

describe('reproduceTaskKeys (docs/decisions/0044)', () => {
  const t = (key: string, role: string, depends_on: string[] = []) => ({ key, role, depends_on });
  const plan = [
    t('qa1', 'tester'),
    t('be', 'backend', ['qa1']),
    t('qa2', 'tester', ['be']),
    t('rv', 'reviewer', ['qa1', 'be', 'qa2']),
  ];

  it('finds the tester task a bug fix builds on, not the tester that verifies the fix', () => {
    expect(reproduceTaskKeys('bug', plan)).toEqual(new Set(['qa1']));
  });

  it('is empty outside bugs, and for a tester no developer builds on', () => {
    expect(reproduceTaskKeys('feature', plan).size).toBe(0);
    expect(reproduceTaskKeys('bug', [t('qa', 'tester'), t('be', 'backend')]).size).toBe(0);
    expect(reproduceTaskKeys(null, plan).size).toBe(0);
  });
});

describe('a plan that changes nothing (docs/decisions/0045)', () => {
  const bug = ctx({ playbook: playbooks.get('bug')! });
  const none = (reason: string | null, tasks: T[] = []): Plan => ({
    ...plan(tasks),
    no_change: reason,
    investigate: null,
  });

  it('is valid with a reason and no tasks, whatever the playbook requires', () => {
    expect(validatePlan(none('site/404.html:39 already has 回到首页'), bug)).toEqual([]);
  });

  it('refuses tasks next to a reason, and an empty reason', () => {
    expect(validatePlan(none('done already', [task('be', 'backend')]), bug)).toEqual([
      'A plan with no_change has no tasks: set no_change to null to plan work.',
    ]);
    expect(validatePlan(none('  '), bug)[0]).toMatch(/no_change is empty/);
  });

  it('still needs tasks when no_change is null', () => {
    expect(validatePlan(none(null), bug)).toContain('The plan has no tasks.');
  });
});

describe('widenNeededPaths (docs/decisions/0049)', () => {
  const tasks = [
    task('T1', 'frontend', { allowed_paths: ['site/projects.html'] }),
    task('T2', 'tester', { depends_on: ['T1'], allowed_paths: ['tests/**'] }),
    task('RV', 'reviewer', { depends_on: ['T2'], allowed_paths: [] }),
  ];

  it('adds what a kept task needed, and nothing a policy forbids or it already has', () => {
    const needed = new Map([
      ['T1', ['tests/public-repo-links.test.mjs', '.github/workflows/ci.yml', 'site/projects.html']],
      ['T2', ['tests/x.test.mjs']],
      ['GONE', ['a.txt']],
    ]);
    const w = widenNeededPaths(tasks, needed, ['.github/workflows/**']);
    expect(w.widened).toEqual([{ key: 'T1', paths: ['tests/public-repo-links.test.mjs'] }]);
    expect(w.tasks[0]!.allowed_paths).toEqual(['site/projects.html', 'tests/public-repo-links.test.mjs']);
    expect(w.tasks[1]).toBe(tasks[1]);
    // A read-only task stays read-only.
    expect(widenNeededPaths(tasks, new Map([['RV', ['a']]]), []).widened).toEqual([]);
  });

  it('counts a file under an allowed or forbidden directory written as `dir/` (docs/decisions/0056)', () => {
    const t = [task('T2', 'tester', { allowed_paths: ['tests/'] })];
    expect(widenNeededPaths(t, new Map([['T2', ['tests/x.test.mjs']]]), []).widened).toEqual([]);
    const fe = [task('T1', 'frontend', { allowed_paths: ['site/'] })];
    expect(widenNeededPaths(fe, new Map([['T1', ['infra/prod/a.tf']]]), ['infra/prod/']).widened).toEqual([]);
  });
});

describe('small issues (docs/decisions/0066)', () => {
  const small = (kind: string) => ctx({ playbook: playbooks.get(kind)!, small: true, readiness: 2 });

  it('accepts one developer task for a small bug or feature, without the playbook chain', () => {
    const fix = plan([task('fix', 'backend', { allowed_paths: ['src/**', 'tests/**'] })]);
    expect(validatePlan(fix, small('bug'))).toEqual([]);
    expect(validatePlan(fix, small('feature'))).toEqual([]);
    // The same plan for an issue that is not small misses the playbook's roles.
    expect(validatePlan(fix, ctx({ playbook: playbooks.get('bug')! })).join()).toMatch(/requires role/);
  });

  it("rejects more tasks than the playbook's small path allows, and says why", () => {
    const errors = validatePlan(featurePlan(), small('feature'));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/small issue: plan at most 2 task/);
    expect(errors[0]).toMatch(/checker verifies the merged work/);
  });

  it('every playbook has a small path for sizes XS and S', () => {
    for (const kind of ['bug', 'feature', 'refactor', 'ops', 'docs'])
      expect(playbooks.get(kind)!.small).toMatchObject({ sizes: ['XS', 'S'], max_tasks: 2 });
  });
});

describe('plans built around the retired change-size limit (docs/decisions/0068)', () => {
  it('are rejected with the reason', () => {
    const p = plan([
      task('be', 'backend', {
        acceptance: [
          { id: 'AC1', text: 'returns CSV', verify: 'test' },
          { id: 'AC2', text: 'diff_size passes: under 800 changed lines', verify: 'test' },
        ],
      }),
    ]);
    const errors = validatePlan(p, ctx());
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/Task "be" criterion AC2 is about the size of the change/);
  });
});
