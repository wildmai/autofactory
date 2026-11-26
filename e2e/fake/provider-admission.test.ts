import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { featurePlan, startStack, turns } from './pdca';

it('reports an unavailable provider without running work or asking the same provider for recovery', async () => {
  const plan = featurePlan();
  const stack = await startStack(mkdtempSync(join(tmpdir(), 'provider-admission-')), [], {
    turns: [
      turns.plan(plan),
      {
        when: { prompt_includes: 'Mode: task execution be\n' },
        events: [1, 2, 3].map((attempt) => ({ type: 'api_retry', attempt, retry_delay_ms: 1000 })),
        sleep_ms: 3000,
        report: plan,
      },
    ],
  });
  try {
    const issue = await stack.openIssue();
    await stack.reach(issue.externalKey, 'escalated', 30_000);
    const detail = await stack.detail(issue.externalKey);
    expect(detail.runs.filter((r) => r.roleId === 'backend')).toHaveLength(1);
    expect(detail.runs.filter((r) => r.roleId === 'supervisor')).toHaveLength(1);
    expect(detail.decisions.at(-1)?.reason).toContain('model gateway or provider is unavailable');
    const response = (await stack.app.request('GET', `/api/work-items/${detail.item.id}`)).json as {
      taskTodos: Array<{ type: string }>;
    };
    expect(response.taskTodos.some((event) => event.type === 'task.todo.started')).toBe(false);
  } finally {
    await stack.stop();
  }
});
