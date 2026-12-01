// Run detail (`/runs/:workItemId`): PDCA cycles, the task plan by stage with sub-issue keys, the selected task's
// agent, session, worktree, budget and live log, check results, Jev answers, supervisor note and tracker mirror.
// Docs/decisions/0062: in tabs (Overview, Agent, Checks, Conversation), each sized to fit one screen.
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { type KeyboardEvent, type ReactNode, useEffect, useState } from 'react';
import {
  type Check,
  type Decision,
  type FactoryEvent,
  type Finding,
  HARNESS_NAME,
  type Judgment,
  type Run,
  type Task,
  type WorkItemDetail,
  api,
  clock,
  command,
  money,
  since,
  useConversation,
  useRoles,
  useWorkItem,
} from '../api';
import { Conversation } from '../components/Conversation';
import { ExpandableText } from '../components/ExpandableText';
import { useProject } from '../components/Layout';
import { TimingPanel } from '../components/Timing';
import { act } from '../components/Toast';
import { Bar, KindPill, StateTag, label, limitText, taskTone } from '../components/ui';

const PAUSABLE = ['triaging', 'planning', 'in_progress', 'replanning', 'needs_info', 'awaiting_human'];
const OPEN = [...PAUSABLE, 'received', 'accepting', 'awaiting_approval', 'escalated', 'paused'];

/** Groups tasks into stages by dependency depth (stage 1 has no dependencies). */
function stagesOf(tasks: Task[]): Task[][] {
  const depth = new Map<string, number>();
  const byKey = new Map(tasks.map((t) => [t.key, t]));
  const d = (t: Task, seen = new Set<string>()): number => {
    if (depth.has(t.key)) return depth.get(t.key)!;
    if (seen.has(t.key)) return 0;
    seen.add(t.key);
    const v = Math.max(0, ...t.dependsOn.map((k) => (byKey.get(k) ? d(byKey.get(k)!, seen) + 1 : 0)));
    depth.set(t.key, v);
    return v;
  };
  const out: Task[][] = [];
  for (const t of tasks) {
    const depth = d(t);
    out[depth] = [...(out[depth] ?? []), t];
  }
  return out.filter(Boolean);
}

function refOf(detail: WorkItemDetail, taskId: string): string | null {
  const l = detail.trackerLinks.find((x) => x.entityType === 'task' && x.entityId === taskId);
  if (!l) return null;
  return detail.item.provider === 'github'
    ? `#${l.externalNumber ?? l.externalId}`
    : (l.externalNumber ?? l.externalId);
}

const minutes = (a: string | null, b: string | null) =>
  a ? Math.max(0, Math.round(((b ? Date.parse(b) : Date.now()) - Date.parse(a)) / 60_000)) : 0;

type Phase = { name: string; cls: string; sub: string; state: 'done' | 'current' | 'pending' | 'failed' };

function cyclesOf(task: Task, runs: Run[], checks: Check[], decisions: Decision[]): Phase[][] {
  const out: Phase[][] = [];
  for (let c = 1; c <= task.cycle; c++) {
    const run = runs.filter((r) => r.taskId === task.id && r.cycle === c)[0];
    const cyc = checks.filter((x) => x.taskId === task.id && x.cycle === c);
    const failed = cyc.filter((x) => !x.ok && !x.detail?.skipped);
    const decision = decisions.filter((x) => x.taskId === task.id && x.cycle === c).at(-1);
    const doing = run?.status === 'running';
    const plan: Phase = { name: 'Plan', cls: 'ph-plan', sub: c === 1 ? 'Done' : 'Reused', state: 'done' };
    const doP: Phase = run
      ? {
          name: 'Do',
          cls: 'ph-do',
          sub: doing
            ? `Running · ${minutes(run.startedAt, null)}m`
            : `${label(run.status)} · ${minutes(run.startedAt, run.endedAt)}m`,
          state: doing ? 'current' : run.status === 'succeeded' ? 'done' : 'failed',
        }
      : { name: 'Do', cls: 'ph-do', sub: 'Pending', state: 'pending' };
    const check: Phase = cyc.length
      ? {
          name: 'Check',
          cls: 'ph-check',
          sub: failed.length
            ? `Failed · ${failed.map((f) => f.name).join(', ')}`
            : cyc.some((x) => x.detail?.skipped)
              ? 'Checks incomplete'
              : 'Passed',
          state: failed.length ? 'failed' : 'done',
        }
      : {
          name: 'Check',
          cls: 'ph-check',
          sub: task.state === 'checking' && c === task.cycle ? 'Running' : 'Pending',
          state: task.state === 'checking' && c === task.cycle ? 'current' : 'pending',
        };
    const actP: Phase = decision
      ? {
          name: 'Act',
          cls: 'ph-act',
          sub: `${label(decision.action)}${decision.ruleId ? ` (${decision.ruleId})` : ''}`,
          state: 'done',
        }
      : {
          name: 'Act',
          cls: 'ph-act',
          sub: task.state === 'deciding' && c === task.cycle ? 'Deciding' : 'Pending',
          state: task.state === 'deciding' && c === task.cycle ? 'current' : 'pending',
        };
    out.push([plan, doP, check, actP]);
  }
  return out;
}

const FINDING_STATUS: Record<Finding['status'], string> = {
  open: 'noted',
  routed: 'sent back',
  fixed: 'fixed',
  unrouted: 'no owner',
};

function TaskTodos({ task, detail }: { task: Task; detail: WorkItemDetail }) {
  const history = (detail.taskTodos ?? []).filter(
    (event) =>
      event.taskId === task.id &&
      event.data.strategy === 'agent' &&
      (event.data.cycle === undefined || event.data.cycle === task.cycle),
  );
  const planned = history.findLastIndex((event) => event.type === 'task.todo.planned');
  const plan = history[planned]?.data.plan;
  const gate = history.filter((event) => event.data.errors?.length).at(-1);
  if (!plan && !gate) return null;
  const updates = history.slice(planned + 1);
  return (
    <section className="card" aria-labelledby="todo-h" data-testid="task-todos">
      <h2 id="todo-h">Execution TODO · {task.key}</h2>
      {gate && (
        <div className="stack-8" data-testid="task-gate-feedback">
          <strong className="s13">
            Gate feedback · attempt {(gate.data.attempt ?? 0) + 1} ·{' '}
            {history.some(
              (event) =>
                event.id > gate.id &&
                (event.type === 'task.todo.planned' || event.type === 'task.todo.verified'),
            )
              ? 'Resolved'
              : gate.data.correcting
                ? 'Correction requested'
                : 'Supervisor review'}
          </strong>
          <ul>
            {gate.data.errors?.map((error) => (
              <li className="s13" key={error}>
                {error}
              </li>
            ))}
          </ul>
        </div>
      )}
      <ol className="stack-16">
        {plan?.tasks.map((step) => {
          const latest = updates.filter((event) => event.data.key === step.key).at(-1);
          const status =
            latest?.type === 'task.todo.verified'
              ? 'Verified'
              : latest?.type === 'task.todo.blocked'
                ? 'Blocked'
                : latest
                  ? 'In progress'
                  : 'Pending';
          return (
            <li key={step.key}>
              <div className="spread">
                <strong>{step.title}</strong>
                <span className="tag">{status}</span>
              </div>
              <p className="s13 ink-2">{step.goal}</p>
              <ul>
                {step.acceptance.map((criterion, index) => (
                  <li className="s13" key={`${criterion.id}-${index}`}>
                    {criterion.id} · {criterion.text}
                  </li>
                ))}
              </ul>
              {latest?.data.review?.summary && <p className="s13 ink-2">{latest.data.review.summary}</p>}
              {latest?.data.error && <p className="s13 fail">{latest.data.error}</p>}
              {latest?.data.commit && (
                <span className="mono small muted">{latest.data.commit.slice(0, 12)}</span>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

/** Findings this task reported, and findings other tasks sent back to it (docs/decisions/0028). */
function TaskFindings({ task, detail }: { task: Task; detail: WorkItemDetail }) {
  const keyOf = (id: string | null) => detail.tasks.find((t) => t.id === id)?.key ?? '—';
  const rows = (detail.findings ?? []).filter((f) => f.taskId === task.id || f.ownerTaskId === task.id);
  return (
    <section aria-labelledby="find-h" className="card" data-testid="task-findings">
      <h2 id="find-h">Findings</h2>
      {rows.length === 0 && <span className="s13 muted">None reported for {task.key}.</span>}
      {rows.map((f) => (
        <div key={f.id} className="row" style={{ alignItems: 'baseline' }}>
          <span className={`pill ${f.severity === 'minor' ? 'tone-idle' : 'tone-warn'}`}>{f.severity}</span>
          <span className="s13">
            <strong>{f.title}</strong>{' '}
            <span className="muted">
              {f.file}
              {f.line === null ? '' : `:${f.line}`} · cycle {f.cycle} ·{' '}
              {f.taskId ? keyOf(f.taskId) : 'checker'} → {f.ownerTaskId ? keyOf(f.ownerTaskId) : 'no owner'} ·{' '}
              {FINDING_STATUS[f.status]}
            </span>
          </span>
        </div>
      ))}
    </section>
  );
}

function AgentLog({ run }: { run: Run | undefined }) {
  const log = useQuery({
    queryKey: ['run-log', run?.id],
    queryFn: async () =>
      (await api<FactoryEvent[]>('GET', `/api/events?run=${run!.id}&type=run.log&limit=500`)).reverse(),
    enabled: !!run,
  });
  const lines = log.data ?? [];
  return (
    <div className="card" style={{ gap: 10 }}>
      <div className="spread" style={{ alignItems: 'center' }}>
        <h3>Agent log</h3>
        <span className="small muted">
          {run?.status === 'running' ? 'Live output' : run ? 'Final transcript' : 'No run yet'}
        </span>
      </div>
      <div role="log" aria-label="Agent log" className="log fill" data-testid="agent-log">
        {lines.length === 0 && <div className="line t">{run ? 'Waiting for output…' : 'Queued'}</div>}
        {lines.map((e) => {
          const d = e.data as { ts?: string; kind?: string; text?: string };
          return (
            <div key={e.id} className="line">
              <span className="t">{new Date(d.ts ?? e.createdAt).toLocaleTimeString()}</span>
              <span className={d.kind ?? ''}>{d.text}</span>
            </div>
          );
        })}
      </div>
      {run && (
        <a className="small" href={`/api/runs/${run.id}/transcript`}>
          Download the raw transcript
        </a>
      )}
    </div>
  );
}

function noul(j: Judgment, q: string): number | null {
  const a = j.answers[q];
  return a && typeof a.noul === 'number' ? a.noul : null;
}

function CheckPanel({ detail, task }: { detail: WorkItemDetail; task: Task }) {
  const cyc = detail.checks.filter((c) => c.taskId === task.id);
  const cycle = cyc.length ? Math.max(...cyc.map((c) => c.cycle)) : task.cycle;
  const latest = new Map(cyc.filter((c) => c.cycle === cycle).map((c) => [c.name, c]));
  const judg = detail.judgments.filter((j) => j.taskId === task.id);
  const acceptance = new Map<string, { text: string; p: number }>();
  for (const j of [...judg].reverse()) {
    if (j.checkpoint !== 'check.acceptance') continue;
    const crit = j.request.state?.criterion;
    const met = noul(j, 'met');
    if (crit && met !== null) acceptance.set(crit.id, { text: crit.text, p: met });
    const rc = noul(j, 'report_consistent');
    if (rc !== null) acceptance.set('report', { text: 'Report matches the evidence', p: rc });
  }
  const fc = judg.find((j) => j.checkpoint === 'act.failure_class');
  const probs = (fc?.answers.class?.probabilities ?? {}) as Record<string, number>;
  const decision = detail.decisions.filter((d) => d.taskId === task.id).at(-1);
  const model = judg[0]?.modelRequested;
  return (
    <section aria-labelledby="chk-h" className="card" style={{ gap: 14 }}>
      <div className="stack" style={{ gap: 2 }}>
        <h2 id="chk-h">Cycle {cycle} check</h2>
        <span className="small muted">
          {decision ? `${clock(decision.createdAt)} · decision: ${decision.action}` : 'No decision yet'}
        </span>
      </div>
      <div className="stack" style={{ gap: 6 }}>
        <h3 className="s13 ink-2">Quality checks</h3>
        {latest.size === 0 && <span className="s13 muted">Not run yet</span>}
        {[...latest.values()].map((c) => (
          <div key={c.name} className="spread s13" data-testid={`check-${c.name}`}>
            <span>{label(c.name)}</span>
            <span className={c.ok ? 'pass' : c.detail?.skipped ? 'muted' : 'fail'}>
              {c.ok ? 'Pass' : c.detail?.skipped ? 'Not run' : 'Fail'} · {c.summary}
            </span>
          </div>
        ))}
      </div>
      <div className="stack-8 divider">
        <div className="spread">
          <h3 className="s13 ink-2">Acceptance criteria</h3>
          <span className="small muted">
            {[...acceptance.values()].filter((a) => a.p >= 0.5).length} of {acceptance.size} met
          </span>
        </div>
        {acceptance.size === 0 && <span className="s13 muted">No answers yet</span>}
        {[...acceptance.entries()].map(([id, a]) => (
          <details key={id} className="criterion">
            <summary>
              <span className="criterion-name">{id === 'report' ? 'Evidence consistency' : id}</span>
              <span className="criterion-preview">{a.text}</span>
              <span className={`tag ${a.p >= 0.5 ? 'tone-ok' : 'tone-warn'}`}>
                {a.p >= 0.5 ? 'Met' : 'Needs review'}
              </span>
            </summary>
            <div className="spread s13">
              <span>
                {id === 'report' ? '' : `${id} · `}
                {a.text}
              </span>
              <span className={a.p >= 0.5 ? 'pass bold' : 'fail bold'} style={{ flex: 'none' }}>
                {a.p >= 0.5 ? 'Met' : 'Not met'} {a.p.toFixed(2)}
              </span>
            </div>
            <Bar pct={a.p * 100} tone={a.p >= 0.5 ? 'good' : 'bad'} />
          </details>
        ))}
        {model && (
          <details className="technical-detail">
            <summary>Evaluation model</summary>
            <span className="mono small muted">{model}</span>
          </details>
        )}
      </div>
      {Object.keys(probs).length > 0 && (
        <div className="stack divider" style={{ gap: 6 }}>
          <h3 className="s13 ink-2">Failure class</h3>
          {Object.entries(probs)
            .sort((a, b) => b[1] - a[1])
            .map(([k, p], i) => (
              <div key={k} className="row s13" style={{ flexWrap: 'nowrap', gap: 10 }}>
                <span style={{ width: 140, flex: 'none' }}>{label(k)}</span>
                <div style={{ flex: 1 }}>
                  <Bar pct={p * 100} tone={i === 0 ? undefined : 'grey'} />
                </div>
                <span style={{ width: 36, textAlign: 'right', fontWeight: i === 0 ? 600 : 400 }}>
                  {p.toFixed(2)}
                </span>
              </div>
            ))}
        </div>
      )}
      {decision && (
        <div className="card inner ph-act" style={{ border: 0 }}>
          <span className="small bold">
            Decision · {label(decision.action)}
            {decision.ruleId ? ` · ${decision.ruleId}` : ''}
          </span>
          <ExpandableText text={decision.reason} title="Read decision details" />
        </div>
      )}
    </section>
  );
}

const TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'agent', label: 'Agent' },
  { id: 'checks', label: 'Checks' },
  { id: 'timing', label: 'Timing' },
  { id: 'conversation', label: 'Conversation' },
] as const;
type TabId = (typeof TABS)[number]['id'];
const tabOfHash = (): TabId | null => {
  const h = window.location.hash.slice(1);
  return TABS.some((t) => t.id === h) ? (h as TabId) : null;
};
/** States where the factory waits for a person: the page opens on the conversation. */
const ASKING = ['needs_info', 'awaiting_human', 'escalated'];

export function RunDetail({ workItemId }: { workItemId: string }) {
  const { project } = useProject();
  const q = useWorkItem(workItemId);
  const roles = useRoles();
  const conversation = useConversation(workItemId);
  const [sel, setSel] = useState<string | null>(null);
  // The tab comes from the address (`#agent`, the Monitor's `#conversation`), else from the item's state once loaded.
  const [chosen, setChosen] = useState<TabId | null>(tabOfHash);
  const loadedState = q.data?.item.state;
  useEffect(() => {
    if (chosen === null && loadedState) setChosen(ASKING.includes(loadedState) ? 'conversation' : 'overview');
  }, [chosen, loadedState]);
  if (q.isLoading) return <p className="muted">Loading…</p>;
  if (!q.data) return <p className="fail">This work item was not found.</p>;
  const d = q.data;
  const item = d.item;
  const tab: TabId = chosen ?? (ASKING.includes(item.state) ? 'conversation' : 'overview');
  const pick = (id: TabId) => {
    setChosen(id);
    window.history.replaceState(window.history.state, '', `#${id}`);
  };
  const onTabKey = (e: KeyboardEvent) => {
    const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!step) return;
    const next = TABS[(TABS.findIndex((t) => t.id === tab) + step + TABS.length) % TABS.length]!.id;
    pick(next);
    document.getElementById(`tab-${next}`)?.focus();
  };
  const task = d.tasks.find((t) => t.id === sel) ?? d.tasks.find((t) => t.state === 'running') ?? d.tasks[0];
  const taskRuns = task ? d.runs.filter((r) => r.taskId === task.id) : [];
  const run = taskRuns[0];
  const role = roles.data?.find((r) => r.id === task?.roleId);
  const supervisorNote = d.decisions.filter((x) => x.decidedBy === 'supervisor').at(-1) ?? null;
  const isOpen = OPEN.includes(item.state);
  const spend = taskRuns.reduce((a, r) => a + Number(r.usage?.cost_usd ?? 0), 0);
  const budgetMin = role?.current.spec.budget.max_minutes ?? 30;
  const ranMin = run ? minutes(run.startedAt, run.endedAt) : 0;
  const subIssues = d.trackerLinks.filter((l) => l.entityType === 'task');
  const milestone = d.trackerLinks.find((l) => l.entityType === 'milestone');
  const pr = d.trackerLinks.find((l) => l.entityType === 'pr');
  const stages = stagesOf(d.tasks);
  const lastCycle = task
    ? Math.max(0, ...d.checks.filter((c) => c.taskId === task.id).map((c) => c.cycle))
    : 0;
  const recentChecks = task ? d.checks.filter((c) => c.taskId === task.id && c.cycle === lastCycle) : [];
  const failedChecks = recentChecks.filter((c) => !c.ok && !c.detail?.skipped).length;
  const messages = conversation.data?.length ?? 0;
  const badges: Record<TabId, ReactNode> = {
    overview: d.tasks.length ? <span className="count">{d.tasks.length}</span> : null,
    agent: run?.status === 'running' ? <span aria-label="running" className="dot live" /> : null,
    checks: lastCycle ? (
      failedChecks ? (
        <span className="count tone-fail">{failedChecks} failed</span>
      ) : recentChecks.some((c) => c.detail?.skipped) ? (
        <span className="count">incomplete</span>
      ) : (
        <span className="count tone-ok">passed</span>
      )
    ) : null,
    timing: null,
    conversation: (
      <>
        {messages > 0 && <span className="count">{messages}</span>}
        {ASKING.includes(item.state) && <span aria-label="waiting for you" className="dot warn" />}
      </>
    ),
  };

  const replan = () => {
    const note = window.prompt('What should the new plan change?');
    if (note !== null) void act('Replan requested', () => command(item.id, 'replan', note ? [note] : []));
  };

  return (
    <>
      <nav aria-label="Breadcrumb" className="row s13 muted">
        <Link to="/">Monitor</Link>
        <span aria-hidden="true">/</span>
        <span>{project?.slug}</span>
        <span aria-hidden="true">/</span>
        <span style={{ color: 'var(--ink)' }}>{item.externalKey}</span>
      </nav>

      <div className="page-head" style={{ alignItems: 'flex-start' }}>
        <div className="stack" style={{ gap: 10, flex: '1 1 520px', minWidth: 0 }}>
          <h1>{item.title}</h1>
          <div className="row run-meta">
            <span className="chip" style={{ background: '#fff', border: '1px solid var(--line-2)' }}>
              {item.externalKey}
            </span>
            <KindPill kind={item.kind} />
            {item.riskFlags.length > 0 && (
              <span className="pill tone-warn">{item.riskFlags.join(', ').replace(/_/g, ' ')}</span>
            )}
            <span
              className={`pill ${item.state === 'escalated' ? 'tone-fail' : item.state === 'done' ? 'tone-ok' : 'tone-run'}`}
              data-testid="item-state"
            >
              {label(item.state)}
            </span>
            <span className="s13 muted">
              {since(item.createdAt) === 'Just now' ? 'Just started' : `Started ${since(item.createdAt)} ago`}{' '}
              · {money(item.spentUsd)} recorded
            </span>
            <details className="run-details">
              <summary>Details</summary>
              <div className="small ink-2">
                Size {item.size ?? 'not estimated'} · Cost reference {limitText(item.budgetUsd)} (observation
                only)
              </div>
            </details>
          </div>
        </div>
        <div className="row">
          <a className="btn" href={item.url} target="_blank" rel="noreferrer">
            Open in {item.provider === 'github' ? 'GitHub' : 'Linear'}
          </a>
          {item.state === 'awaiting_approval' && (
            <button
              type="button"
              className="btn dark"
              onClick={() => act('Approved', () => command(item.id, 'approve'))}
            >
              Approve
            </button>
          )}
          {item.state === 'escalated' && (
            <button
              type="button"
              className="btn"
              onClick={() => act('Retrying', () => command(item.id, 'retry'))}
            >
              Retry
            </button>
          )}
          {item.state === 'paused' ? (
            <button
              type="button"
              className="btn"
              onClick={() => act('Resumed', () => command(item.id, 'resume'))}
            >
              Resume
            </button>
          ) : (
            PAUSABLE.includes(item.state) && (
              <button
                type="button"
                className="btn"
                onClick={() => act('Paused', () => command(item.id, 'pause'))}
              >
                Pause
              </button>
            )
          )}
          {isOpen && (
            <button type="button" className="btn" onClick={replan}>
              Request replan
            </button>
          )}
          {isOpen && (
            <button
              type="button"
              className="btn danger"
              onClick={() =>
                window.confirm('Stop this run and cancel its tasks?') &&
                act('Stopped', () => command(item.id, 'stop'))
              }
            >
              Stop run
            </button>
          )}
        </div>
      </div>

      <div role="tablist" aria-label="Run sections" className="tabs" onKeyDown={onTabKey}>
        {TABS.map((t) => (
          <button
            key={t.id}
            id={`tab-${t.id}`}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            aria-controls={`panel-${t.id}`}
            tabIndex={tab === t.id ? 0 : -1}
            onClick={() => pick(t.id)}
            data-testid={`tab-${t.id}`}
          >
            {t.label}
            {badges[t.id]}
          </button>
        ))}
      </div>

      <div role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`} className="tab-panel">
        {tab === 'overview' && (
          <div className="columns">
            <div className="wide stack-16">
              {task && <TaskTodos task={task} detail={d} />}
              {task && (
                <section aria-labelledby="pdca-h" className="card">
                  <div className="spread">
                    <h2 id="pdca-h">Progress · {task.key}</h2>
                    <span className="small muted">
                      Cycle {task.cycle} · {label(task.state)}
                    </span>
                  </div>
                  {cyclesOf(task, d.runs, d.checks, d.decisions).map((phases, i) => (
                    <div key={`c${i + 1}`} className="row">
                      <span className="s13 strong ink-2" style={{ width: 72 }}>
                        Cycle {i + 1}
                      </span>
                      {phases.map((p, j) => (
                        <span key={p.name} className="row" style={{ gap: 8 }}>
                          {j > 0 && (
                            <span aria-hidden="true" className="arrow">
                              →
                            </span>
                          )}
                          <span
                            className={`phase ${p.state === 'pending' ? 'pending' : p.state === 'failed' ? 'failed' : p.cls} ${p.state === 'current' ? 'current' : ''}`}
                          >
                            <span className="name">
                              {p.state === 'current' && <span aria-hidden="true" className="dot" />}
                              {p.name}
                            </span>
                            <span className="sub">{p.sub}</span>
                          </span>
                        </span>
                      ))}
                    </div>
                  ))}
                </section>
              )}

              <section aria-labelledby="plan-h" className="card">
                <div className="spread">
                  <h2 id="plan-h">Task plan{d.plan ? ` · v${d.plan.version}` : ''}</h2>
                  <span className="small muted">
                    {d.tasks.length} tasks{subIssues.length ? ', each mirrored as a sub-issue' : ''}. Select
                    one to inspect its agent and checks.
                  </span>
                </div>
                <div className="plan-progress">
                  <span>
                    {d.tasks.filter((t) => t.state === 'accepted').length} of {d.tasks.length} tasks completed
                  </span>
                  <Bar
                    pct={
                      d.tasks.length
                        ? (100 * d.tasks.filter((t) => t.state === 'accepted').length) / d.tasks.length
                        : 0
                    }
                    tone="good"
                  />
                </div>
                {d.plan && <ExpandableText text={d.plan.body.summary} title="Read the full plan" />}
                {d.tasks.length === 0 && <p className="muted">No plan yet.</p>}
                <div className="scroll-x">
                  <div className="task-plan">
                    {stages.map((stage, i) => (
                      <div key={stage.map((t) => t.key).join()} className="task-stage">
                        <span className="stage-number" title="Dependency order">
                          {i + 1}
                        </span>
                        <div className="stack-8 task-stage-items">
                          {stage.map((t) => (
                            <button
                              key={t.id}
                              type="button"
                              className="item-card"
                              aria-pressed={t.id === task?.id}
                              onClick={() => setSel(t.id)}
                              data-testid={`task-${t.key}`}
                            >
                              <span className="spread" style={{ width: '100%', alignItems: 'center' }}>
                                <span className="key">{refOf(d, t.id) ?? t.key}</span>
                                <span className={`tag ${taskTone(t.state)}`}>{label(t.state)}</span>
                              </span>
                              <span className="title">{t.title}</span>
                              <span className="small ink-2">
                                {label(t.roleId)} · {HARNESS_NAME[t.harness]} · cycle {t.cycle}
                              </span>
                            </button>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </section>
            </div>

            <aside className="side" style={{ flexBasis: 340 }}>
              <section aria-labelledby="sup-h" className="card" style={{ gap: 8 }}>
                <h2 id="sup-h">Latest update</h2>
                <ExpandableText
                  text={
                    supervisorNote?.reason ?? d.plan?.body.summary ?? 'Your team’s updates will appear here.'
                  }
                />
                {d.plan && (
                  <span className="small muted">
                    Plan v{d.plan.version} · {clock(d.plan.createdAt)}
                  </span>
                )}
              </section>
              <section aria-labelledby="sync-h" className="card" style={{ gap: 8 }}>
                <h2 id="sync-h">Connected work</h2>
                <div className="spread s13">
                  <span className="ink-2">Sub-issues</span>
                  <span>
                    {subIssues.length
                      ? `${subIssues.length} · ${d.tasks.filter((t) => ['accepted', 'failed', 'cancelled', 'superseded'].includes(t.state)).length} closed`
                      : 'none'}
                  </span>
                </div>
                <div className="spread s13">
                  <span className="ink-2">Milestone</span>
                  <span>
                    {milestone ? (
                      milestone.url ? (
                        <a href={milestone.url}>{milestone.externalId}</a>
                      ) : (
                        milestone.externalId
                      )
                    ) : (
                      'none'
                    )}
                  </span>
                </div>
                <div className="spread s13">
                  <span className="ink-2">Pull request</span>
                  <span>
                    {pr?.url ? <a href={pr.url}>#{pr.externalNumber ?? pr.externalId}</a> : 'not opened'}
                  </span>
                </div>
                <div className="spread s13">
                  <span className="ink-2">State</span>
                  <span>{label(item.state)}</span>
                </div>
              </section>
            </aside>
          </div>
        )}

        {(tab === 'agent' || tab === 'checks') && !task && <p className="muted">No plan yet.</p>}

        {(tab === 'agent' || tab === 'checks') && task && d.tasks.length > 1 && (
          <div className="row task-pick">
            <span className="small bold ink-2">Task</span>
            {d.tasks.map((t) => (
              <button
                key={t.id}
                type="button"
                className="chip"
                aria-pressed={t.id === task.id}
                onClick={() => setSel(t.id)}
                title={t.title}
                data-testid={`pick-${t.key}`}
              >
                <span className="mono">{t.key}</span>
                <span className={`tag ${taskTone(t.state)}`}>{label(t.state)}</span>
              </button>
            ))}
          </div>
        )}

        {tab === 'agent' && task && (
          <div className="columns">
            <div className="wide">
              <AgentLog run={run} />
            </div>
            <aside className="side" style={{ flexBasis: 360 }}>
              <section aria-labelledby="task-h" className="card" style={{ gap: 12 }}>
                <div className="row" style={{ gap: 10 }}>
                  <h2 id="task-h" style={{ fontSize: 18 }}>
                    {role?.current.spec.name ?? label(task.roleId)}
                  </h2>
                  <span className="pill tone-dark">{HARNESS_NAME[task.harness]}</span>
                  <StateTag state={task.state} />
                </div>
                <p className="ink-2">
                  {task.key}: {task.title}
                </p>
                <div className="facts">
                  <div className="fact">
                    <span>Tracker item</span>
                    <span className="mono s13">{refOf(d, task.id) ?? '–'}</span>
                  </div>
                  <div className="fact">
                    <span>Session</span>
                    <span className="mono s13">{run?.sessionId?.slice(0, 13) ?? 'not started'}</span>
                  </div>
                  <div className="fact">
                    <span>Cycle</span>
                    <span className="s13">{task.cycle}</span>
                  </div>
                  <div className="fact">
                    <span>
                      {taskRuns.some((r) => !r.usage || r.usage.cost_known === false)
                        ? 'Recorded spend (cost unknown)'
                        : taskRuns.some((r) => r.usage?.incomplete)
                          ? 'Recorded spend (partial)'
                          : 'Spend'}
                    </span>
                    <span className="s13">{money(spend)}</span>
                  </div>
                  <div className="fact" style={{ flexBasis: '100%' }}>
                    <span>Worktree</span>
                    <span className="mono s13" style={{ overflowWrap: 'anywhere' }}>
                      {task.branch ?? 'not created'}
                    </span>
                  </div>
                </div>
                <div className="stack" style={{ gap: 6 }}>
                  <div className="spread small muted">
                    <span>Time budget</span>
                    <span>
                      {ranMin}m of {budgetMin}m
                    </span>
                  </div>
                  <Bar pct={(ranMin / budgetMin) * 100} />
                </div>
              </section>
              <section aria-labelledby="report-h" className="card" style={{ gap: 8 }}>
                <h2 id="report-h">Latest work report</h2>
                <ExpandableText
                  text={
                    (run?.output as { summary?: string } | null)?.summary ?? run?.error ?? 'No report yet.'
                  }
                />
              </section>
            </aside>
          </div>
        )}

        {tab === 'checks' && task && (
          <div className="columns">
            <div className="wide">
              <CheckPanel detail={d} task={task} />
            </div>
            <aside className="side" style={{ flexBasis: 360 }}>
              <TaskFindings task={task} detail={d} />
            </aside>
          </div>
        )}

        {tab === 'timing' && <TimingPanel workItemId={item.id} live={isOpen} />}
        {tab === 'conversation' && <Conversation item={item} open={isOpen} />}
      </div>
    </>
  );
}
