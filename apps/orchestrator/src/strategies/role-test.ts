// Section 13 (Agent roles, "test on a sample task"): run a role version, usually a draft, on a fixed sample task
// in a throwaway clone of the project's repository. Nothing is pushed; the result is a `role.test_run` event.
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { getSchema } from '@factory/contracts';
import { appendEvent } from '@factory/db';
import { supervisorWriteConfigured, throttleEvents } from '@factory/harness';
import { getRoleVersion, loadSkills, resolveRole, tierModel } from '@factory/registry';
import { type AppContext, loadProject, sandboxFor, storeRunLog } from '../context';
import { agentEnv } from '../jobs/work';
import { projectPath } from '../project-dir';

export const SAMPLE_TASK = {
  title: 'Sample task: improve the README by one sentence',
  goal: 'Add one accurate sentence to README.md that says how to run the tests. Change nothing else.',
  criteria: [{ id: 'AC1', text: 'README.md says how to run the tests, and no other file changed.' }],
  allowedPaths: ['README.md'],
};

export function sampleTaskPrompt(task: string | null): string {
  return [
    `# Task sample: ${SAMPLE_TASK.title}`,
    'This is a test run of a role version on a sample task. Nothing you do is merged or pushed.',
    `## Goal\n\n${task ?? SAMPLE_TASK.goal}`,
    `## Acceptance criteria\n\n${SAMPLE_TASK.criteria.map((c) => `- ${c.id}: ${c.text}`).join('\n')}`,
    `## Paths\n\nYou may change only:\n${SAMPLE_TASK.allowedPaths.map((p) => `- ${p}`).join('\n')}`,
    '## Output\n\nFinish by returning a report that matches the provided schema.',
  ].join('\n\n');
}

export async function roleTestJob(
  ctx: AppContext,
  data: { testId: string; projectId: string; roleId: string; version: number; task: string | null },
): Promise<void> {
  const { project, config } = await loadProject(ctx.db, data.projectId);
  const row = await getRoleVersion(ctx.db, data.roleId, data.version);
  if (!row) throw new Error(`role ${data.roleId} v${data.version} not found`);
  const ws = await ctx.workspace(project);
  await ws.ensureRepo();
  const dir = projectPath(ctx, project, 'test-runs', data.testId);
  execFileSync('git', ['clone', '--quiet', ws.repoDir, dir]);
  const role = resolveRole(row, {
    skills: loadSkills(ctx.registry.configDir, dir),
    mcp: ctx.registry.mcp,
    defaultModel: tierModel(config),
  });
  const started = Date.now();
  const base = {
    projectId: project.id,
    data: { test_id: data.testId, role: data.roleId, version: data.version },
  };
  await appendEvent(ctx.db, { ...base, type: 'role.test_run.started' });
  ctx.notify();
  const controller = new AbortController();
  const publish = throttleEvents((e) => {
    storeRunLog(ctx, {
      projectId: project.id,
      type: 'role.test_run.log',
      data: { test_id: data.testId, ...e },
    });
  });
  try {
    if (!ctx.harnessAvailable(role.harness, config))
      throw new Error(`harness ${role.harness} is not available`);
    const r = await ctx.harnesses[role.harness].run(
      {
        runId: data.testId,
        projectSlug: project.slug,
        cwd: dir,
        role,
        supervisorWorkspace: supervisorWriteConfigured(role)
          ? 'isolated-write'
          : role.id === 'supervisor' && role.harness === 'claude_code'
            ? 'native-plan'
            : undefined,
        prompt: sampleTaskPrompt(data.task),
        outputSchema: getSchema(role.outputSchema),
        timeoutMs: role.budget.max_minutes * 60_000,
        env: agentEnv(ctx, config),
        container: sandboxFor(ctx.env, config, role),
      },
      publish,
      controller.signal,
    );
    await appendEvent(ctx.db, {
      ...base,
      type: 'role.test_run',
      data: {
        ...base.data,
        status: r.status,
        error: r.error ?? (r.validationErrors.length ? r.validationErrors.join('; ') : null),
        output: r.output,
        cost_usd: r.usage.costUsd,
        duration_ms: Date.now() - started,
        transcript: r.transcriptPath,
      },
    });
  } catch (err) {
    await appendEvent(ctx.db, {
      ...base,
      type: 'role.test_run',
      data: {
        ...base.data,
        status: 'failed',
        error: (err as Error).message,
        output: null,
        cost_usd: 0,
        duration_ms: Date.now() - started,
      },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
    ctx.notify();
  }
}
