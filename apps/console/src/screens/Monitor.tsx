// Monitor (`/`): KPI tiles, the pipeline board by PDCA stage, the attention queue, capacity and recent events.
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import {
  type Attention,
  type FactoryEvent,
  type WorkItem,
  api,
  clock,
  command,
  money,
  queryClient,
  since,
  useAttention,
  useEvents,
  useMetrics,
  useWorkItems,
} from '../api';
import { AskFactory } from '../components/AskFactory';
import { HowLoud } from '../components/HowLoud';
import { useProject } from '../components/Layout';
import { NewIssue } from '../components/NewIssue';
import { act } from '../components/Toast';
import { KindPill, describeEvent, limitText } from '../components/ui';

const STAGES = [
  { name: 'Triage', hint: 'Jev classifies, code routes', cls: 'ph-triage' },
  { name: 'Plan', hint: 'Supervisor decomposes the work', cls: 'ph-plan' },
  { name: 'Do', hint: 'Role agents in isolated worktrees', cls: 'ph-do' },
  { name: 'Check', hint: 'Tests, Jev gates, cross-review', cls: 'ph-check' },
  { name: 'Act', hint: 'Accept, rework, replan or escalate', cls: 'ph-act' },
] as const;
const SOURCES = [
  { label: 'All sources', value: null },
  { label: 'GitHub', value: 'github' },
  { label: 'Linear', value: 'linear' },
] as const;

function Card({ item }: { item: WorkItem }) {
  const b = item.board!;
  return (
    <Link
      to="/runs/$workItemId"
      params={{ workItemId: item.id }}
      className="item-card"
      data-testid={`card-${item.externalKey}`}
    >
      <div className="spread">
        <span className="key">{item.externalKey}</span>
        <KindPill kind={item.kind} />
      </div>
      <span className="title">{item.title}</span>
      <span className="small ink-2">{b.agents}</span>
      {b.flag && <span className={`tag tone-${b.tone ?? 'idle'}`}>{b.flag}</span>}
      <span className="foot">
        {b.live && <span aria-label="Running" className="dot live" />}
        Cycle {b.cycle} · {since(item.createdAt)} · {money(item.spentUsd)}
      </span>
    </Link>
  );
}

const KINDS = ['feature', 'bug', 'idea', 'refactor', 'docs', 'ops', 'question'] as const;

function AttentionCard({ a }: { a: Attention }) {
  if (a.kind === 'harness')
    return (
      <div className="card inner" data-testid={`attention-harness-${a.harness}`}>
        <span className="tag tone-fail">Harness check failed</span>
        <span className="strong">{a.harness === 'codex' ? 'Codex CLI' : 'Claude Code'}</span>
        <span className="s13 ink-2">{a.reason}. New runs on it wait.</span>
        <div className="row" style={{ marginTop: 4 }}>
          <Link to="/settings" hash="harnesses" className="btn">
            Open settings
          </Link>
        </div>
      </div>
    );
  if (a.kind === 'outbox')
    return (
      <div className="card inner" data-testid={`attention-outbox-${a.outboxId}`}>
        <span className="tag tone-fail">Tracker write failed</span>
        <span className="strong">{a.op}</span>
        <span className="s13 ink-2">{a.reason}</span>
        <div className="row" style={{ marginTop: 4 }}>
          <button
            type="button"
            className="btn"
            onClick={() => act('Retrying the write', () => api('POST', `/api/outbox/${a.outboxId}/retry`))}
          >
            Retry
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => act('Write skipped', () => api('POST', `/api/outbox/${a.outboxId}/skip`))}
          >
            Skip
          </button>
          <button
            type="button"
            className="btn danger"
            onClick={() =>
              window.confirm('Delete this failed tracker write?') &&
              act('Write deleted', () => api('DELETE', `/api/outbox/${a.outboxId}`))
            }
          >
            Delete
          </button>
        </div>
      </div>
    );
  const label =
    a.state === 'awaiting_approval'
      ? ['Approval', 'tone-run']
      : a.state === 'awaiting_human'
        ? ['Triage decision', 'tone-warn']
        : a.state === 'needs_info'
          ? ['Needs info', 'tone-warn']
          : ['Escalation', 'tone-fail'];
  const id = a.workItemId!;
  return (
    <div className="card inner" data-testid={`attention-${a.key}`}>
      <span className={`tag ${label[1]}`}>{label[0]}</span>
      <span className="strong">
        {a.title} · {a.key}
      </span>
      {a.reason && <span className="s13 ink-2">{a.reason}</span>}
      <div className="row" style={{ marginTop: 4 }}>
        {a.state === 'awaiting_human' ? (
          KINDS.slice(0, 4).map((k) => (
            <button
              key={k}
              type="button"
              className="btn"
              onClick={() => act(`Type set to ${k}`, () => command(id, 'type', [k]))}
            >
              {k[0]!.toUpperCase() + k.slice(1)}
            </button>
          ))
        ) : a.state === 'awaiting_approval' ? (
          <>
            <button
              type="button"
              className="btn dark"
              onClick={() => act('Approved', () => command(id, 'approve'))}
            >
              Approve
            </button>
            <Link to="/runs/$workItemId" params={{ workItemId: id }} className="btn">
              Review
            </Link>
          </>
        ) : a.state === 'needs_info' ? (
          <Link to="/runs/$workItemId" params={{ workItemId: id }} hash="conversation" className="btn dark">
            Answer
          </Link>
        ) : (
          <Link to="/runs/$workItemId" params={{ workItemId: id }} className="btn">
            Open run
          </Link>
        )}
      </div>
    </div>
  );
}

function EventLine({ e }: { e: FactoryEvent }) {
  return (
    <li className="row s13" style={{ flexWrap: 'nowrap', alignItems: 'flex-start', gap: 12 }}>
      <span className="key" style={{ flex: 'none', paddingTop: 1 }}>
        {clock(e.createdAt)}
      </span>
      <span>
        {e.key && <span className="mono small strong">{e.key} </span>}
        {describeEvent(e)}
      </span>
    </li>
  );
}

export function Monitor() {
  const { project } = useProject();
  const [source, setSource] = useState<string | null>(null);
  const metrics = useMetrics(project?.id);
  const items = useWorkItems(project?.id);
  const attention = useAttention();
  const events = useEvents(project?.id, undefined, 12);
  const m = metrics.data;
  const cards = (items.data ?? []).filter((i) => i.board?.stage && (!source || i.provider === source));
  const waiting = (attention.data ?? []).filter((a) => a.projectId === project?.id);
  const paused = m?.intakePaused ?? false;
  const running = m ? m.agents.claude_code.running + m.agents.codex.running : 0;
  const slots = m ? m.agents.claude_code.slots + m.agents.codex.slots : 0;
  const spendPct = m?.dailyCap ? Math.min(100, (m.spendToday / m.dailyCap) * 100) : 0;

  const toggleIntake = () =>
    act(paused ? 'Intake resumed' : 'Intake paused', async () => {
      const config = await api<Record<string, unknown>>('GET', `/api/projects/${project!.id}/settings`);
      const policies = { ...(config.policies as object), intake_paused: !paused };
      await api('PUT', `/api/projects/${project!.id}/settings`, { ...config, policies });
      await queryClient.invalidateQueries({ queryKey: ['metrics'] });
    });

  return (
    <>
      <div className="page-head">
        <div className="stack">
          <h1>Monitor</h1>
          <p className="muted">
            Every work item in {project?.slug}, by PDCA stage. Updates as agents report.
          </p>
        </div>
        <div className="row">
          {/* biome-ignore lint/a11y/useSemanticElements: a segmented control, styled as one group of buttons */}
          <div role="group" aria-label="Filter by source" className="segmented">
            {SOURCES.map((s) => (
              <button
                key={s.label}
                type="button"
                aria-pressed={source === s.value}
                onClick={() => setSource(s.value)}
              >
                {s.label}
              </button>
            ))}
          </div>
          <button type="button" className="btn" onClick={toggleIntake}>
            {paused ? 'Resume intake' : 'Pause intake'}
          </button>
          <NewIssue />
        </div>
      </div>

      <section aria-label="Summary" className="tiles">
        <div className="tile">
          <span className="label">Active runs</span>
          <span className="value" data-testid="kpi-active">
            {m?.activeItems ?? '–'}
          </span>
          <span className="hint">Across {m?.stages ?? 0} stages</span>
        </div>
        <div className="tile">
          <span className="label">Agents running</span>
          <span className="value">
            {running} / {slots}
          </span>
          <span className="hint">
            Claude Code {m?.agents.claude_code.running ?? 0} · Codex {m?.agents.codex.running ?? 0}
          </span>
        </div>
        <div className={`tile${m?.awaiting.total ? ' attention' : ''}`}>
          <span className="label">Awaiting you</span>
          <span className="value">{m?.awaiting.total ?? 0}</span>
          <span className="hint">
            {m?.awaiting.approvals ?? 0} approval · {m?.awaiting.decisions ?? 0} decisions
          </span>
        </div>
        <div className="tile">
          <span className="label">Spend today</span>
          <span className="value">{money(m?.spendToday)}</span>
          <span className="hint">Daily cost reference: {limitText(m?.dailyCap)} (observation only)</span>
          <div className="bar thin">
            <div style={{ width: `${spendPct}%` }} />
          </div>
        </div>
        <div className="tile">
          <span className="label">First-pass acceptance</span>
          <span className="value">
            {m?.firstPass.pct == null ? '–' : `${Math.round(m.firstPass.pct * 100)}%`}
          </span>
          <span className="hint">
            Last 7 days · {m?.firstPass.accepted ?? 0} of {m?.firstPass.total ?? 0} tasks
          </span>
        </div>
      </section>

      {paused && (
        <output className="card inner tone-warn">
          Intake is paused: new issues are stored but not picked up.
        </output>
      )}

      <div className="columns">
        <section aria-labelledby="board-h" className="wide stack-12">
          <div className="spread">
            <h2 id="board-h">Pipeline</h2>
            <span className="small muted">Select a card to open its run</span>
          </div>
          <div className="scroll-x">
            <div className="board">
              {STAGES.map((s) => {
                const lane = cards.filter((c) => c.board!.stage === s.name);
                return (
                  <div key={s.name} className="lane" data-testid={`lane-${s.name}`}>
                    <div className="lane-head">
                      <div className="spread" style={{ alignItems: 'center' }}>
                        <span className={`lane-name ${s.cls}`}>{s.name}</span>
                        <span className="s13 ink-2 strong">{lane.length}</span>
                      </div>
                      <span className="small ink-2">{s.hint}</span>
                    </div>
                    {lane.length === 0 && <div className="empty">Nothing in this stage</div>}
                    {lane.map((i) => (
                      <Card key={i.id} item={i} />
                    ))}
                  </div>
                );
              })}
            </div>
          </div>
        </section>

        <aside className="side">
          <section aria-labelledby="att-h" className="card">
            <div className="spread" style={{ alignItems: 'center' }}>
              <h2 id="att-h">Needs your attention</h2>
              <span className="pill tone-warn bold">{waiting.length}</span>
            </div>
            {waiting.length === 0 && <p className="s13 muted">Nothing waits on you.</p>}
            {waiting.map((a) => (
              <AttentionCard key={a.workItemId ?? a.harness ?? a.op ?? a.since} a={a} />
            ))}
          </section>

          <AskFactory />

          <HowLoud projectId={project?.id} />

          <section aria-labelledby="cap-h" className="card">
            <h2 id="cap-h">Capacity</h2>
            {(['claude_code', 'codex'] as const).map((h) => {
              const a = m?.agents[h];
              return (
                <div key={h} className="stack" style={{ gap: 6 }}>
                  <div className="spread s13">
                    <span className="strong">{h === 'codex' ? 'Codex CLI' : 'Claude Code'}</span>
                    <span className="ink-2">
                      {a?.version ? `${a.running} of ${a.slots} slots` : 'not installed'}
                    </span>
                  </div>
                  <div className="bar thick">
                    <div style={{ width: `${a?.slots ? (a.running / a.slots) * 100 : 0}%` }} />
                  </div>
                </div>
              );
            })}
            <div className="spread s13 divider">
              <span className="strong">Jev judgments</span>
              <span className="ink-2">
                {m?.jev.today ?? 0} today
                {m?.jev.p50Ms != null ? ` · p50 ${(m.jev.p50Ms / 1000).toFixed(1)} s` : ''} ·{' '}
                {m?.jev.fallbacks ?? 0} fallbacks
              </span>
            </div>
          </section>

          <section aria-labelledby="ev-h" className="card" style={{ gap: 10 }}>
            <h2 id="ev-h">Recent events</h2>
            <ol className="stack" style={{ listStyle: 'none', margin: 0, padding: 0, gap: 10 }}>
              {(events.data ?? [])
                .filter((e) => e.type !== 'run.log')
                .map((e) => (
                  <EventLine key={e.id} e={e} />
                ))}
            </ol>
          </section>
        </aside>
      </div>
    </>
  );
}
