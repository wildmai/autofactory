import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  SCHEMA_NAMES,
  type WorkReport,
  dereference,
  getSchema,
  harnessSchema,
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
  wait: null,
  findings: [],
};

describe('contracts', () => {
  it.each(SCHEMA_NAMES)('%s follows the strict-mode rules', (name) => {
    expect(strictModeViolations(harnessSchema(getSchema(name)))).toEqual([]);
  });

  it('requires explicit nullable coordination fields on the wire while accepting historical reports', () => {
    const canonical = getSchema('work_report');
    const wire = harnessSchema(canonical);
    expect(canonical.required).not.toContain('next_step');
    expect(wire.required).toContain('next_step');
    expect(validate('work_report', validReport).ok).toBe(true);
    expect(harnessSchema(getSchema('decision')).required as string[]).toContain('assessment');
  });

  it('accepts a valid work report and rejects a missing field', () => {
    expect(validate('work_report', validReport).ok).toBe(true);
    const { status: _s, ...missing } = validReport;
    const r = validate('work_report', missing);
    expect(r.ok).toBe(false);
    expect(r.errors.join()).toContain('status');
  });

  it('requires findings on a work report, with the review finding shape (0028)', () => {
    const finding = {
      severity: 'major',
      file: 'src/greet.js',
      line: 4,
      title: 'Empty name crashes',
      detail: 'TypeError',
      criterion_id: null,
    };
    expect(validate('work_report', { ...validReport, findings: [finding] }).ok).toBe(true);
    expect(validate('work_report', { ...validReport, findings: [{ ...finding, severity: 'low' }] }).ok).toBe(
      false,
    );
    const { findings: _f, ...missing } = validReport;
    expect(validate('work_report', missing).errors.join()).toContain('findings');
  });

  it('rejects additional properties', () => {
    expect(
      validate('decision', {
        action: 'accept',
        reason: 'x',
        rework_instructions: null,
        question_for_human: null,
        investigate: null,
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
      no_change: null,
      investigate: null,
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
    execFileSync(process.execPath, ['--import', 'tsx', 'scripts/gen-types.ts'], { cwd: root });
    expect(readFileSync(join(root, 'src/generated/types.ts'), 'utf8')).toBe(before);
  });
});
