// Docs/decisions/0080: a call a role's ask rules held waits here, on every screen, for a person to allow or decline
// it. Both send the work item a command (`allow` / `deny`), as `/factory allow` on the issue does; the task's next
// run goes on in the same session.
import { useState } from 'react';
import { type ToolApproval, api, queryClient, useToolApprovals } from '../api';
import { act } from './Toast';

function Approval({ a, projectId }: { a: ToolApproval; projectId: string }) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const decide = async (command: 'allow' | 'deny') => {
    setBusy(true);
    const words = command === 'deny' ? reason.trim().split(/\s+/).filter(Boolean) : [];
    const ok = await act(
      command === 'allow' ? `${a.taskKey} goes on with the call` : `${a.taskKey} goes on without it`,
      () =>
        api('POST', `/api/work-items/${a.workItemId}/commands`, {
          command,
          args: [a.taskKey, a.ref, ...words],
        }),
    );
    setBusy(false);
    if (ok) void queryClient.invalidateQueries({ queryKey: ['tool-approvals', projectId] });
  };
  return (
    <div className="card inner" style={{ gap: 8 }}>
      <div className="s13">
        <span className="strong">{a.role}</span> wants to run, in task{' '}
        <span className="mono">{a.taskKey}</span> of {a.itemKey} <span className="muted">{a.itemTitle}</span>
      </div>
      <pre className="mono s13" style={{ margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
        {a.call}
      </pre>
      {a.rule && (
        <div className="s13 muted">
          The role&apos;s rule <span className="mono">{a.rule}</span> asks a person first.
        </div>
      )}
      <div className="row" style={{ alignItems: 'flex-end', flexWrap: 'wrap' }}>
        <button type="button" className="btn primary" disabled={busy} onClick={() => void decide('allow')}>
          Allow once
        </button>
        <label className="field" style={{ flexBasis: 240, flexGrow: 1 }}>
          Why not (optional, the agent reads it)
          <input
            className="input"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            aria-label={`Why ${a.taskKey} should not make this call`}
          />
        </label>
        <button type="button" className="btn" disabled={busy} onClick={() => void decide('deny')}>
          Decline
        </button>
      </div>
    </div>
  );
}

/** Calls of the selected project that wait for a person; nothing when there are none. */
export function ToolApprovals({ projectId }: { projectId: string | undefined }) {
  const approvals = useToolApprovals(projectId);
  const list = approvals.data ?? [];
  if (!projectId || list.length === 0) return null;
  return (
    <section className="card" aria-label="Calls waiting for approval" style={{ marginBottom: 16 }}>
      <div>
        <h3 style={{ fontSize: 15 }}>Agents are waiting for your approval</h3>
        <p className="s13 muted">
          The task is held until someone decides. Allow runs this one call; Decline tells the agent why, and
          it carries on without it.
        </p>
      </div>
      {list.map((a) => (
        <Approval key={a.id} a={a} projectId={projectId} />
      ))}
    </section>
  );
}
