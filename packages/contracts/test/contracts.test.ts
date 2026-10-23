import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  SCHEMA_NAMES,
  type WorkReport,
  dereference,
  getSchema,
  strictModeViolations,
  validate,
} from '../src/index';

const validReport: WorkReport = {
  status: 'done',
  summary: 'Added endpoint',
  files_changed: ['src/a.ts'],
  commands_run: [{ cmd: 'npm test', exit_code: 0 }],
  acceptance: [{ id: 'AC1', met: true, evidence: 'test passes' }],
  open_questions: [],
  risks: [],
  follow_ups: [],
};

describe('contracts', () => {
  it.each(SCHEMA_NAMES)('%s follows the strict-mode rules', (name) => {
    expect(strictModeViolations(getSchema(name))).toEqual([]);
  });

  it('accepts a valid work report and rejects a missing field', () => {
    expect(validate('work_report', validReport).ok).toBe(true);
    const { status: _s, ...missing } = validReport;
    const r = validate('work_report', missing);
    expect(r.ok).toBe(false);
    expect(r.errors.join()).toContain('status');
  });

  it('rejects additional properties', () => {
    expect(
      validate('decision', {
        action: 'accept',
        reason: 'x',
        rework_instructions: null,
        question_for_human: null,
        x: 1,
      }).ok,
    ).toBe(false);
  });

  it('accepts null for nullable plan harness and rejects an unknown harness', () => {
    const plan = {
      summary: 's',
      assumptions: [],
      risks: [],
      needs_human_approval: false,
      tasks: [
        {
          key: 'be',
          title: 't',
          role: 'backend',
          harness: null,
          goal: 'g',
          depends_on: [],
          allowed_paths: ['src/**'],
          acceptance: [{ id: 'AC1', text: 'x', verify: 'test' }],
          estimate_minutes: 30,
        },
      ],
    };
    expect(validate('plan', plan).ok).toBe(true);
    plan.tasks[0]!.harness = 'cursor' as never;
    expect(validate('plan', plan).ok).toBe(false);
  });

  it('dereferences $defs into an equivalent schema with no $ref', () => {
    const inlined = dereference(getSchema('triage'));
    expect(JSON.stringify(inlined)).not.toContain('$ref');
    expect(JSON.stringify(inlined)).not.toContain('$defs');
    expect(strictModeViolations(inlined)).toEqual([]);
  });

  it('generated types are up to date', () => {
    const root = join(__dirname, '..');
    const before = readFileSync(join(root, 'src/generated/types.ts'), 'utf8');
    execFileSync('npx', ['tsx', 'scripts/gen-types.ts'], { cwd: root });
    expect(readFileSync(join(root, 'src/generated/types.ts'), 'utf8')).toBe(before);
  });
});
