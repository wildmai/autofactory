import type { DbOrTx } from './client';
import { events } from './schema';

export type EventInput = {
  projectId: string;
  workItemId?: string | null;
  taskId?: string | null;
  runId?: string | null;
  type: string;
  data: Record<string, unknown>;
};

/** Appends one row to the events ledger; callers pass the transaction that made the change. */
export async function appendEvent(db: DbOrTx, e: EventInput): Promise<number> {
  const [row] = await db
    .insert(events)
    .values({
      projectId: e.projectId,
      workItemId: e.workItemId ?? null,
      taskId: e.taskId ?? null,
      runId: e.runId ?? null,
      type: e.type,
      data: e.data,
    })
    .returning({ id: events.id });
  return row!.id;
}
