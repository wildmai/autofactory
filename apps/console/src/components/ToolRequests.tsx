// Docs/decisions/0037: a tool call an agent was refused asks the operator, on every screen, whether its role may
// make it. Allow publishes a new role version with the rule; the role's next run has it.
import { useState } from 'react';
import { type ToolRequest, api, queryClient, useToolRequests } from '../api';
import { act } from './Toast';

function Request({ r, projectId }: { r: ToolRequest; projectId: string }) {
  const [rule, setRule] = useState(r.rule);
  const [busy, setBusy] = useState(false);
  const done = () => {
    void queryClient.invalidateQueries({ queryKey: ['tool-requests', projectId] });
    void queryClient.invalidateQueries({ queryKey: ['roles'] });
  };
  const decide = async (what: 'allow' | 'dismiss') => {
    setBusy(true);
    const ok = await act(what === 'allow' ? `${r.roleName} may now use ${rule.trim()}` : 'Dismissed', () =>
      api('POST', `/api/roles/${r.role}/${what}-tool`, { projectId, rule: what === 'allow' ? rule : r.rule }),
    );
    setBusy(false);
    if (ok) done();
  };
  const where = [r.itemKey, r.taskKey].filter(Boolean).join(' ');
  return (
    <div className="card inner" style={{ gap: 8 }}>
      <div className="s13">
        <span className="strong">{r.roleName}</span> was refused{' '}
        <span className="mono">
          {r.tool}
          {r.detail ? `: ${r.detail}` : ''}
        </span>
        {where && <span className="muted"> in {where}</span>}
        {r.count > 1 && <span className="muted"> ({r.count} times)</span>}
      </div>
      <div className="row" style={{ alignItems: 'flex-end', flexWrap: 'wrap' }}>
        <label className="field" style={{ flexBasis: 280, flexGrow: 1 }}>
          Rule to allow
          <input
            className="input mono"
            value={rule}
            onChange={(e) => setRule(e.target.value)}
            aria-label={`Rule to allow for ${r.roleName}`}
          />
        </label>
        <button
          type="button"
          className="btn primary"
          disabled={busy || !rule.trim()}
          onClick={() => void decide('allow')}
        >
          Allow for {r.roleName}
        </button>
        <button type="button" className="btn" disabled={busy} onClick={() => void decide('dismiss')}>
          Dismiss
        </button>
      </div>
      {r.blockedBy.length > 0 && (
        <div className="s13 muted">
          The role denies this with <span className="mono">{r.blockedBy.join(', ')}</span>; allowing removes
          that rule.
        </div>
      )}
    </div>
  );
}

/** Refused tool calls of the selected project; nothing when there are none. */
export function ToolRequests({ projectId }: { projectId: string | undefined }) {
  const requests = useToolRequests(projectId);
  const list = requests.data ?? [];
  if (!projectId || list.length === 0) return null;
  return (
    <section className="card" aria-label="Refused tool calls" style={{ marginBottom: 16 }}>
      <div>
        <h3 style={{ fontSize: 15 }}>Agents were refused a tool</h3>
        <p className="s13 muted">
          Allow adds the rule to the role and publishes it; its next run can use the tool. The refused run is
          not repeated.
        </p>
      </div>
      {list.map((r) => (
        <Request key={`${r.role} ${r.rule}`} r={r} projectId={projectId} />
      ))}
    </section>
  );
}
