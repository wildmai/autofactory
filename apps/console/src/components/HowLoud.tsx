// Docs/decisions/0084: how loud the factory was this week, how often people answered what it asked, and whether its
// proactive features are still wanted. A feature that went quiet can be resumed here.
import { type NoiseReport, api, queryClient, useNoise } from '../api';
import { act } from './Toast';

const FEATURE: Record<NoiseReport['proactive'][number]['feature'], string> = {
  follow_ups: 'Follow-up proposals',
  main_health: 'Default-branch bugs',
};

export function HowLoud({ projectId }: { projectId: string | undefined }) {
  const r = useNoise(projectId).data;
  if (!projectId || !r) return null;
  const resume = (feature: string) =>
    act(`${FEATURE[feature as keyof typeof FEATURE]} resumed`, async () => {
      await api('POST', `/api/projects/${projectId}/proactive/${feature}/resume`, {});
      await queryClient.invalidateQueries({ queryKey: ['noise', projectId] });
    });
  return (
    <section aria-labelledby="loud-h" className="card">
      <h2 id="loud-h">How loud</h2>
      <p className="s13 muted">The last {r.days} days.</p>
      <div className="spread s13">
        <span className="strong">Messages to people</span>
        <span className="ink-2">
          {r.messages.total}
          {r.messages.perItem !== null ? ` · ${r.messages.perItem} per item` : ''}
        </span>
      </div>
      <div className="spread s13">
        <span className="strong">Asks answered within a day</span>
        <span className="ink-2" data-testid="asks-answered">
          {r.asks.total ? `${r.asks.answered} of ${r.asks.total} (${r.asks.pct}%)` : 'none asked'}
        </span>
      </div>
      <div className="spread s13">
        <span className="strong">Reminders answered</span>
        <span className="ink-2">
          {r.reminders.sent ? `${r.reminders.answered} of ${r.reminders.sent}` : 'none sent'}
        </span>
      </div>
      {r.proactive
        .filter((p) => p.on)
        .map((p) => (
          <div key={p.feature} className="stack divider" style={{ gap: 6 }}>
            <div className="spread s13">
              <span className="strong">{FEATURE[p.feature]}</span>
              <span className="ink-2">
                {p.wanted} wanted · {p.unwanted} not · {p.open} open
              </span>
            </div>
            {p.quiet && (
              <div className="spread s13" style={{ alignItems: 'center' }}>
                <span className="tone-warn">Quiet: the last three were not wanted.</span>
                <button type="button" className="btn" onClick={() => void resume(p.feature)}>
                  Resume
                </button>
              </div>
            )}
          </div>
        ))}
    </section>
  );
}
