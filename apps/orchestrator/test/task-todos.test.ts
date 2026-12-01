import {
  type Plan,
  type WorkReport,
  getSchema,
  reviewOutputErrors,
  strictModeViolations,
  validateAgainst,
} from '@factory/contracts';
import { expect, it } from 'vitest';
import {
  factoryCriteriaFor,
  stepReportErrors,
  taskExecutionSchema,
  todoErrors,
} from '../src/jobs/task-todos';

const task = {
  roleId: 'backend',
  allowedPaths: ['src/**', 'tests/**'],
  acceptance: [{ id: 'AC1' }, { id: 'AC2' }],
};
const criterion = (id: string) => ({ id, text: `Prove ${id}`, verify: 'test' as const });
const plan: Plan = {
  summary: 'Two verified behaviors',
  assumptions: [],
  risks: [],
  needs_human_approval: false,
  no_change: null,
  investigate: null,
  tasks: ['parse', 'search'].map((key, index) => ({
    key,
    role: 'backend',
    harness: null,
    title: key,
    goal: `Implement ${key} and execute its test.`,
    depends_on: index ? ['parse'] : [],
    allowed_paths: ['src/**', 'tests/**'],
    acceptance: [criterion(`AC${index + 1}`)],
    estimate_minutes: 10,
  })),
};

it('accepts either an execution report or an optional plan without mixing their contracts', () => {
  const schema = taskExecutionSchema(getSchema('work_report'));
  expect(strictModeViolations(schema)).toEqual([]);
  expect(validateAgainst(schema, { result: plan }).ok).toBe(true);
  expect(validateAgainst(schema, { result: { ...plan, no_change: { reason: 'skip' } } }).ok).toBe(false);
  expect(validateAgainst(schema, { result: { status: 'done', summary: 'No evidence' } }).ok).toBe(false);
});

it('requires complete coverage and an executable dependency order', () => {
  expect(todoErrors(plan, task)).toEqual([]);
  expect(todoErrors({ ...plan, tasks: [plan.tasks[0]!] }, task)).toContain(
    'Missing acceptance coverage for AC2.',
  );
  expect(todoErrors({ ...plan, tasks: [plan.tasks[1]!, plan.tasks[0]!] }, task).join(' ')).toContain(
    'not an earlier step',
  );
});

it('does not count one piece of evidence three times for a step refining the same parent ID', () => {
  const criteria = Array.from({ length: 3 }, () => ({ id: 'AC1' }));
  const claim = (evidence: string) => ({ id: 'AC1', met: true, evidence });
  const report = { status: 'done', wait: null, acceptance: [claim('signatures match')] } as WorkReport;
  expect(stepReportErrors(report, criteria)).toHaveLength(1);
  report.acceptance.push(claim('both dependencies resolved'), claim('contract clauses recorded'));
  expect(stepReportErrors(report, criteria)).toEqual([]);
  report.acceptance = [{ id: 'AC1-1', met: true, evidence: 'signatures match' }];
  expect(stepReportErrors(report, criteria)[0]).toContain('Allowed IDs: ["AC1"]');
  expect(stepReportErrors(report, criteria)[0]).toContain('Unknown IDs: ["AC1-1"]');
});

it('defers only unambiguous command-only claims backed by a configured required check', () => {
  const criteria: Plan['tasks'][number]['acceptance'] = [
    { id: 'AC1', verify: 'command', text: '`npm run build`' },
    { id: 'AC2', verify: 'command', text: 'Check the response by running `npm run build`.' },
    { id: 'AC3', verify: 'command', text: '`npm test`' },
    { id: 'AC4', verify: 'test', text: '`npm run build`' },
  ];
  const managed = factoryCriteriaFor(criteria, [
    { name: 'build', command: 'npm run build', required: true },
    { name: 'test', command: 'npm test', required: false },
  ]);
  expect(managed).toEqual([{ id: 'AC1', name: 'build', command: 'npm run build' }]);
  const report = { status: 'done', wait: null, acceptance: [] } as unknown as WorkReport;
  expect(stepReportErrors(report, criteria, new Set(managed.map((check) => check.id)))).toEqual([
    expect.stringContaining('["AC2","AC3","AC4"]'),
  ]);
  expect(stepReportErrors({ ...report, status: 'blocked' }, [criteria[0]!], new Set(['AC1']))).toEqual([]);
});

it('requires actionable review feedback before passing it to another agent', () => {
  expect(reviewOutputErrors({ verdict: 'request_changes', summary: 'placeholder2', findings: [] })).toEqual([
    expect.stringContaining('actionable findings'),
  ]);
  expect(
    reviewOutputErrors({ verdict: 'approve', summary: 'All original behaviors are covered.', findings: [] }),
  ).toEqual([]);
  expect(
    reviewOutputErrors({
      verdict: 'approve',
      summary: 'Approved.',
      findings: [
        {
          severity: 'major',
          file: 'src/lib/parse.ts',
          line: null,
          title: 'Missing AC1',
          detail: 'Add its behavior test.',
          criterion_id: 'AC1',
        },
      ],
    }),
  ).toContain('An approving verdict cannot contain an unresolved major or blocker finding.');
});

it('rejects role changes, path widening, duplicate keys and unknown criteria', () => {
  const changed = structuredClone(plan);
  Object.assign(changed.tasks[1]!, {
    key: 'parse',
    role: 'architect',
    allowed_paths: ['**'],
    acceptance: [criterion('AC3')],
  });
  const errors = todoErrors(changed, task).join(' ');
  expect(errors).toContain('Duplicate or empty step key');
  expect(errors).toContain('parent role');
  expect(errors).toContain("parent's allowed paths");
  expect(errors).toContain('unknown acceptance ID AC3');
});

it('admits narrower files, subtrees and read-only TODOs without permitting scope escape', () => {
  const narrowed = structuredClone(plan);
  narrowed.tasks[0]!.allowed_paths = ['src/lib/parse.ts', 'tests/unit/parse.test.ts'];
  narrowed.tasks[1]!.allowed_paths = ['src/content/books/demo/**'];
  expect(todoErrors(narrowed, task)).toEqual([]);
  narrowed.tasks[0]!.allowed_paths = [];
  expect(todoErrors(narrowed, task)).toEqual([]);
  for (const path of [
    '../src/file.ts',
    'src/../secret.ts',
    'C:/src/file.ts',
    '/src/file.ts',
    'web/**',
    'src/{../web,lib}/**',
  ]) {
    narrowed.tasks[0]!.allowed_paths = [path];
    expect(todoErrors(narrowed, task).join(' ')).toContain("parent's allowed paths");
  }
  narrowed.tasks[0]!.allowed_paths = ['src/lib/parse.ts'];
  expect(todoErrors(narrowed, { ...task, allowedPaths: [] }).join(' ')).toContain("parent's allowed paths");
});
