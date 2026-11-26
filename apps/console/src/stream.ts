// Section 13.2: one SSE message per events row; the browser resumes with Last-Event-ID after a reconnect.
// Each message invalidates the TanStack Query caches it affects, and run logs are appended in place.
import { useEffect, useState } from 'react';
import { type FactoryEvent, queryClient } from './api';

export const STREAM_TYPES = [
  'work_item.state',
  'work_item.created',
  'task.state',
  'run.started',
  'run.log',
  'run.finished',
  'judgment.created',
  'decision.created',
  'attention.changed',
  'outbox.failed',
  'harness.health',
  'plan.applied',
  'plan.rejected',
  'command.received',
  'integration.checked',
  'budget.reference_changed',
  'budget.recovered',
  'budget.recovery_required',
  'binding.verified',
  'schedule.fired',
  'role.test_run.started',
  'role.test_run.log',
  'role.test_run',
  'ownership.reverted',
  'jev.health',
  'cleanup.finished',
  'workspace.tidied',
  'calibration.filled',
  'retro.finished',
  'notification.sent',
  'issue.requested',
  'message.received',
  'message.posted',
  'message.answered',
  'watchdog.healed',
  'watchdog.recovered',
  'pr.refreshed',
  'reminder.sent',
  'follow_ups.checked',
  // Docs/decisions/0080
  'tool_approval.requested',
  'tool_approval.decided',
  // Docs/decisions/0048, 0082
  'preference.recorded',
  'preference.retired',
  'preference.restored',
  'preference.merged',
  'preference.superseded',
  // Docs/decisions/0084
  'proactive.quieted',
  'proactive.resumed',
] as const;

function apply(e: FactoryEvent): void {
  const inv = (key: unknown[]) => void queryClient.invalidateQueries({ queryKey: key });
  if (e.type === 'run.log' && e.runId) {
    queryClient.setQueryData<FactoryEvent[]>(['run-log', e.runId], (old) => (old ? [...old, e] : old));
    return;
  }
  if (e.type.startsWith('role.test_run')) {
    inv(['test-runs']);
    return;
  }
  if (e.type === 'binding.verified') inv(['projects']);
  if (e.type === 'run.finished') inv(['tool-requests', e.projectId]);
  if (e.type.startsWith('tool_approval.') || e.type === 'task.state') inv(['tool-approvals', e.projectId]);
  if (e.type.startsWith('preference.')) inv(['preferences', e.projectId]);
  if (e.type.startsWith('proactive.') || e.type.startsWith('message.') || e.type === 'reminder.sent')
    inv(['noise', e.projectId]);
  inv(['work-items', e.projectId]);
  inv(['metrics', e.projectId]);
  inv(['events']);
  inv(['attention']);
  if (e.workItemId) inv(['work-item', e.workItemId]);
  else if (e.type.startsWith('message.') || e.type === 'issue.requested')
    inv(['project', e.projectId, 'conversation']);
  if (e.runId) inv(['run-log', e.runId]);
}

/** Subscribes while mounted; returns whether the stream is connected. */
export function useStream(projectId: string | undefined): boolean {
  const [connected, setConnected] = useState(false);
  useEffect(() => {
    if (!projectId) return;
    const source = new EventSource(`/api/stream?project=${projectId}`, { withCredentials: true });
    const onMessage = (m: MessageEvent<string>) => {
      try {
        apply(JSON.parse(m.data) as FactoryEvent);
      } catch {
        // Ignore malformed frames; the 30 s refetch covers gaps.
      }
    };
    for (const t of STREAM_TYPES) source.addEventListener(t, onMessage as EventListener);
    source.onmessage = onMessage;
    // A new stream starts at the newest event: refetch once, so what happened before it connected (a binding verified
    // while the console switched to its project) is not missed until the 30 s refetch.
    source.onopen = () => {
      setConnected(true);
      void queryClient.invalidateQueries();
    };
    source.onerror = () => setConnected(false);
    return () => {
      source.close();
      setConnected(false);
    };
  }, [projectId]);
  return connected;
}
