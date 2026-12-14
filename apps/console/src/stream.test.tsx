import { expect, it, vi } from 'vitest';
import { type FactoryEvent, queryClient } from './api';
import { streamBatch } from './stream';

it('coalesces project refreshes and retains the newest 500 log lines', () => {
  vi.useFakeTimers();
  const invalidate = vi.spyOn(queryClient, 'invalidateQueries').mockResolvedValue();
  const batch = streamBatch();
  const event = { projectId: 'a', type: 'task.state', workItemId: 'w' } as FactoryEvent;
  try {
    batch.push(event);
    batch.push(event);
    vi.advanceTimersByTime(200);
    expect(invalidate.mock.calls.filter(([q]) => q?.queryKey?.[0] === 'metrics')).toEqual([
      [{ queryKey: ['metrics', 'a'] }],
    ]);
    const key = ['run-log', 'r'];
    queryClient.setQueryData(
      key,
      Array.from({ length: 500 }, (_, id) => ({ ...event, id })),
    );
    batch.push({ ...event, type: 'run.log', runId: 'r', id: 500 });
    const lines = queryClient.getQueryData<FactoryEvent[]>(key)!;
    expect(lines).toHaveLength(500);
    expect(lines[0]?.id).toBe(1);
    expect(lines.at(-1)?.id).toBe(500);
  } finally {
    batch.close();
    queryClient.clear();
    invalidate.mockRestore();
    vi.useRealTimers();
  }
});
