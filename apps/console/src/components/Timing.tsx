// Docs/decisions/0066: where a work item's time went: every PDCA phase, every task's cycles and attempts, and the
// cumulative agent time, from GET /api/work-items/:id/timing.
import { useQuery } from '@tanstack/react-query';
import { api, clock } from '../api';
import { label } from './ui';

type Phase = 'Plan' | 'Do' | 'Check' | 'Act' | 'Wait';
type Attempt = {
  runId: string;
  status: string;
  start: string | null;
  ms: number;
  open: boolean;
  wrapUp: string | null;
};
export type WorkItemTiming = {
  totalMs: number;
  open: boolean;
  byPhase: Record<Phase, number>;
  personMs: number;
  spans: Array<{ state: string; phase: Phase; person: boolean; start: string; ms: number; open: boolean }>;
  tasks: Array<{
    key: string;
    role: string;
    state: string;
    ms: number;
    agentMs: number;
    cycles: Array<{
      cycle: number;
      ms: number;
      byPhase: Partial<Record<Phase | 'Queue', number>>;
      attempts: Attempt[];
    }>;
  }>;
  itemRuns: Array<Attempt & { kind: string; role: string; label: string | null }>;
  agentMs: number;
};

export const useTiming = (id: string, live: boolean) =>
  useQuery({
    queryKey: ['work-item-timing', id],
    queryFn: () => api<WorkItemTiming>('GET', `/api/work-items/${id}/timing`),
    // Open work keeps counting; refresh the clock while it runs.
    refetchInterval: live ? 15_000 : false,
  });

/** `1h 05m`, `12m 30s`, `45s`. */
export function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

const PHASES: Array<{ id: Phase; cls: string; text: string }> = [
  { id: 'Plan', cls: 'ph-plan', text: 'Plan (triage and planning)' },
  { id: 'Do', cls: 'ph-do', text: 'Do (tasks running)' },
  { id: 'Check', cls: 'ph-check', text: 'Check (merged work checked)' },
  { id: 'Act', cls: 'ph-act', text: 'Act (approval, escalation)' },
  { id: 'Wait', cls: 'ph-wait', text: 'Waiting (questions, paused)' },
];
const TASK_COLUMNS: Array<{ id: Phase | 'Queue'; text: string }> = [
  { id: 'Wait', text: 'Waiting on others' },
  { id: 'Queue', text: 'Queued' },
  { id: 'Do', text: 'Do' },
  { id: 'Check', text: 'Check' },
  { id: 'Act', text: 'Act' },
];

function AttemptList({ attempts }: { attempts: Attempt[] }) {
  if (!attempts.length) return <span className="muted">none</span>;
  return (
    <span className="stack-8">
      {attempts.map((a, n) => (
        <span key={a.runId} title={a.wrapUp ?? undefined}>
          #{n + 1} {label(a.status)} · {duration(a.ms)}
          {a.open ? ' so far' : ''}
          {a.wrapUp ? ' · wrapped up' : ''}
        </span>
      ))}
    </span>
  );
}

export function TimingPanel({ workItemId, live }: { workItemId: string; live: boolean }) {
  const q = useTiming(workItemId, live);
  if (q.isLoading) return <p className="muted">Loading…</p>;
  if (q.isError || !q.data) return <p className="muted">Timing is not available.</p>;
  const t = q.data;
  const total = Math.max(
    1,
    Object.values(t.byPhase).reduce((n, x) => n + x, 0),
  );
  return (
    <div className="stack-16" data-testid="timing">
      <section aria-labelledby="timing-h" className="card stack-12">
        <h2 id="timing-h">Elapsed time</h2>
        <div className="row-16">
          <div className="stack-8">
            <span className="small muted">Total{t.open ? ' so far' : ''}</span>
            <span className="strong" data-testid="timing-total">
              {duration(t.totalMs)}
            </span>
          </div>
          <div className="stack-8">
            <span className="small muted">Agent time (all runs added up)</span>
            <span className="strong" data-testid="timing-agent">
              {duration(t.agentMs)}
            </span>
          </div>
          <div className="stack-8">
            <span className="small muted">Waiting on people</span>
            <span className="strong">{duration(t.personMs)}</span>
          </div>
        </div>
        <div aria-hidden="true" className="bands">
          {PHASES.filter((p) => t.byPhase[p.id] > 0).map((p) => (
            <div key={p.id} className={p.cls} style={{ width: `${(100 * t.byPhase[p.id]) / total}%` }}>
              {p.id}
            </div>
          ))}
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>PDCA phase</th>
                <th>Elapsed</th>
                <th>Share</th>
              </tr>
            </thead>
            <tbody>
              {PHASES.map((p) => (
                <tr key={p.id} data-testid={`timing-phase-${p.id}`}>
                  <td>{p.text}</td>
                  <td>{duration(t.byPhase[p.id])}</td>
                  <td>{Math.round((100 * t.byPhase[p.id]) / total)}%</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section aria-labelledby="timing-tasks-h" className="card stack-12">
        <h2 id="timing-tasks-h">Tasks, cycles and attempts</h2>
        {t.tasks.length === 0 && <p className="muted">No tasks yet.</p>}
        {t.tasks.length > 0 && (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Task · cycle</th>
                  {TASK_COLUMNS.map((c) => (
                    <th key={c.id}>{c.text}</th>
                  ))}
                  <th>Attempts (agent runs)</th>
                  <th>Elapsed</th>
                </tr>
              </thead>
              <tbody>
                {t.tasks.flatMap((task) => [
                  <tr key={task.key} data-testid={`timing-task-${task.key}`}>
                    <td>
                      {task.key}{' '}
                      <span className="muted">
                        ({task.role}, {label(task.state)})
                      </span>
                    </td>
                    <td colSpan={TASK_COLUMNS.length} className="muted">
                      Agent time {duration(task.agentMs)}
                    </td>
                    <td>{task.cycles.reduce((n, c) => n + c.attempts.length, 0)} run(s)</td>
                    <td className="strong">{duration(task.ms)}</td>
                  </tr>,
                  ...task.cycles.map((c) => (
                    <tr key={`${task.key}-${c.cycle}`} data-testid={`timing-cycle-${task.key}-${c.cycle}`}>
                      <td className="muted">&nbsp;&nbsp;cycle {c.cycle}</td>
                      {TASK_COLUMNS.map((col) => (
                        <td key={col.id}>{c.byPhase[col.id] ? duration(c.byPhase[col.id]!) : '–'}</td>
                      ))}
                      <td>
                        <AttemptList attempts={c.attempts} />
                      </td>
                      <td>{duration(c.ms)}</td>
                    </tr>
                  )),
                ])}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section aria-labelledby="timing-runs-h" className="card stack-12">
        <h2 id="timing-runs-h">Planning, decisions and checking</h2>
        {t.itemRuns.length === 0 ? (
          <p className="muted">No supervisor or checker runs.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Run</th>
                  <th>Started</th>
                  <th>Status</th>
                  <th>Elapsed</th>
                </tr>
              </thead>
              <tbody>
                {t.itemRuns.map((r) => (
                  <tr key={r.runId} title={r.wrapUp ?? undefined}>
                    <td>
                      {r.role} {r.label ? <span className="muted">({r.label})</span> : null}
                    </td>
                    <td>{r.start ? clock(r.start) : '–'}</td>
                    <td>
                      {label(r.status)}
                      {r.wrapUp ? ' · wrapped up' : ''}
                    </td>
                    <td>
                      {duration(r.ms)}
                      {r.open ? ' so far' : ''}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section aria-labelledby="timing-spans-h" className="card stack-12">
        <h2 id="timing-spans-h">Timeline</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>State</th>
                <th>Phase</th>
                <th>From</th>
                <th>Elapsed</th>
              </tr>
            </thead>
            <tbody>
              {t.spans.map((s) => (
                <tr key={`${s.state}-${s.start}`}>
                  <td>{label(s.state)}</td>
                  <td>
                    {s.phase}
                    {s.person ? ' · waiting on a person' : ''}
                  </td>
                  <td>{clock(s.start)}</td>
                  <td>
                    {duration(s.ms)}
                    {s.open ? ' so far' : ''}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
