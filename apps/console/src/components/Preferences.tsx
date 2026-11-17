// Docs/decisions/0048, 0082: what the factory remembers for the project. Active preferences can be forgotten; retired
// ones show who retired them and why (a person, or the weekly review's merge or supersede) and can be restored.
import { type Preference, api, queryClient, usePreferences } from '../api';
import { act } from './Toast';

/** Briefings carry the newest this many active preferences (MAX_IN_BRIEFING in the orchestrator). */
const IN_BRIEFING = 30;

export function Preferences({ projectId }: { projectId: string }) {
  const list = usePreferences(projectId).data ?? [];
  const active = list.filter((p) => p.active);
  const retired = list.filter((p) => !p.active);
  const change = (p: Preference, verb: 'forget' | 'restore') =>
    act(verb === 'forget' ? `P-${p.number} forgotten` : `P-${p.number} restored`, async () => {
      await api('POST', `/api/projects/${projectId}/preferences/${p.number}/${verb}`, {});
      await queryClient.invalidateQueries({ queryKey: ['preferences', projectId] });
    });
  return (
    <section className="card" aria-label="Preferences">
      <div>
        <h3 style={{ fontSize: 15 }}>Preferences</h3>
        <p className="s13 muted">
          Decisions people made that every later plan and briefing follows. A weekly review merges ones that
          say the same thing and retires ones a newer one reverses; Restore undoes either.
        </p>
      </div>
      {active.length > IN_BRIEFING && (
        <p className="s13 tone-warn">
          {active.length} are active; briefings carry the newest {IN_BRIEFING}. Forget the ones that no longer
          matter.
        </p>
      )}
      {active.length === 0 && <p className="s13 muted">Nothing remembered yet.</p>}
      {[...active].reverse().map((p) => (
        <div key={p.id} className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
          <div className="s13" style={{ minWidth: 0 }}>
            <span className="mono">P-{p.number}</span> <span className="strong">{p.title}</span>: {p.decision}
            <div className="muted">by {p.author === 'review' ? 'the weekly review' : `@${p.author}`}</div>
          </div>
          <button type="button" className="btn" onClick={() => void change(p, 'forget')}>
            Forget
          </button>
        </div>
      ))}
      {retired.length > 0 && (
        <details>
          <summary className="s13">Retired ({retired.length})</summary>
          <div className="stack-8" style={{ marginTop: 8 }}>
            {retired.map((p) => (
              <div
                key={p.id}
                className="row"
                style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}
              >
                <div className="s13 muted" style={{ minWidth: 0 }}>
                  <span className="mono">P-{p.number}</span> {p.title}: {p.decision}
                  <div>
                    {p.retiredReason ?? 'forgotten'}
                    {p.retiredBy && p.retiredBy !== 'review' ? ` by @${p.retiredBy}` : ''}
                  </div>
                </div>
                <button type="button" className="btn" onClick={() => void change(p, 'restore')}>
                  Restore
                </button>
              </div>
            ))}
          </div>
        </details>
      )}
    </section>
  );
}
