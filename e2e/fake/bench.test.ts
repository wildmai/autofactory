// docs/decisions/0043: the benchmark runner drives the whole factory, plays the person and judges the result.
// Fake mode: the fake harness writes the reference solution, so the runner's wiring is tested without a model.
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTask } from '@factory/bench';
import { loadTask } from '@factory/bench/tasks';
import { TEST_DATABASE_URL } from '@factory/db/testing';
import { FAKE_HARNESS_DIR } from '@factory/fake-harness';
import { skeleton } from '@factory/orchestrator/testing';
import { describe, expect, it } from 'vitest';
import { report, useScenario } from './helpers';

const scratch = mkdtempSync(join(tmpdir(), 'e2e-bench-'));

describe('benchmark runner', () => {
  it('runs a task end to end, judges it on the hidden tests and records the metrics', async () => {
    const task = loadTask('feature-slugify');
    useScenario(scratch, {
      turns: [
        {
          files: task.solutionFiles,
          report: report({
            summary: 'Added slugify()',
            files_changed: Object.keys(task.solutionFiles),
            commands_run: [{ cmd: "node --test 'tests/*.test.js'", exit_code: 0 }],
          }),
        },
      ],
    });
    const outDir = join(scratch, 'slugify');
    const lines: string[] = [];
    const result = await runTask(task, {
      model: null,
      databaseUrl: TEST_DATABASE_URL,
      outDir,
      fakeHarnessDir: FAKE_HARNESS_DIR,
      overrides: skeleton,
      projectOverrides: { policies: { checker: false } },
      pollMs: 300,
      timeoutMinutes: 3,
      log: (l) => lines.push(l),
    });

    expect(result).toMatchObject({ id: 'feature-slugify', success: true });
    expect(result.reason).toMatch(/hidden tests pass \(ended in awaiting_approval\)/);
    expect(result.outcome).toMatchObject({
      branchExists: true,
      srcChanged: ['src/strings.js'],
      escalations: 0,
    });
    expect(result.outcome.states).toContain('in_progress');
    expect(result.metrics.runs).toBeGreaterThanOrEqual(1);
    expect(result.metrics.workerRuns).toBe(1);
    expect(result.metrics.humanTouches).toBe(0);
    expect(result.metrics.decisions).toContain('R5 accept impl');
    expect(lines.some((l) => l.includes('PASS'))).toBe(true);
    // The result and the agents' transcripts are kept next to the factory log.
    expect(JSON.parse(readFileSync(join(outDir, 'result.json'), 'utf8')).success).toBe(true);
    expect(readFileSync(join(outDir, 'factory.log'), 'utf8')).toContain('work item transition');
  });
});
