// Docs/decisions/0066: where a work item's time went, by PDCA phase, task, cycle and attempt. Pure: computed from
// the ledger's state transitions and runs, so every delay can be read back after the fact.

export type PdcaPhase = 'Plan' | 'Do' | 'Check' | 'Act' | 'Wait';

/** The PDCA phase of each work item state (section 6), and whether it waits on a person. */
export const ITEM_PHASE: Record<string, { phase: PdcaPhase; person?: boolean }> = {
  received: { phase: 'Plan' },
  triaging: { phase: 'Plan' },
  planning: { phase: 'Plan' },
  replanning: { phase: 'Plan' },
  needs_info: { phase: 'Wait', person: true },
  awaiting_human: { phase: 'Wait', person: true },
  in_progress: { phase: 'Do' },
  accepting: { phase: 'Check' },
  awaiting_approval: { phase: 'Act', person: true },
  escalated: { phase: 'Act', person: true },
  paused: { phase: 'Wait', person: true },
};

/** Task states by phase: waiting for dependencies or a slot, the run, the checks and judgments, the Act decision. */
export const TASK_PHASE: Record<string, { phase: PdcaPhase | 'Queue'; person?: boolean }> = {
  pending: { phase: 'Wait' },
  ready: { phase: 'Queue' },
  running: { phase: 'Do' },
  checking: { phase: 'Check' },
  deciding: { phase: 'Act' },
  escalated: { phase: 'Wait', person: true },
};

const TERMINAL = new Set(['done', 'rejected', 'cancelled', 'failed', 'accepted', 'superseded']);

export type TimingInput = {
  item: { createdAt: Date; state: string };
  /** work_item.state events, oldest first. */
  itemEvents: Array<{ at: Date; from: string; to: string }>;
  tasks: Array<{ id: string; key: string; role: string; state: string; cycle: number; createdAt: Date }>;
  /** task.state events, oldest first; `cycle` is the task's cycle after the transition. */
  taskEvents: Array<{ taskId: string; at: Date; from: string; to: string; cycle: number }>;
  runs: Array<{
    id: string;
    taskId: string | null;
    kind: string;
    role: string;
    label?: string | null;
    cycle: number | null;
    status: string;
    startedAt: Date | null;
    endedAt: Date | null;
    wrapUp?: string | null;
  }>;
  now: Date;
};

export type Span = {
  state: string;
  phase: PdcaPhase | 'Queue';
  person: boolean;
  start: string;
  ms: number;
  open: boolean;
};
export type Attempt = {
  runId: string;
  status: string;
  start: string | null;
  ms: number;
  open: boolean;
  wrapUp: string | null;
};
export type CycleTiming = {
  cycle: number;
  ms: number;
  byPhase: Partial<Record<PdcaPhase | 'Queue', number>>;
  attempts: Attempt[];
};
export type TaskTiming = {
  key: string;
  role: string;
  state: string;
  ms: number;
  agentMs: number;
  cycles: CycleTiming[];
};
export type WorkItemTiming = {
  /** From intake to the end (a terminal state) or now. */
  totalMs: number;
  open: boolean;
  byPhase: Record<PdcaPhase, number>;
  /** Time spent waiting on a person (included in byPhase). */
  personMs: number;
  spans: Span[];
  tasks: TaskTiming[];
  /** Runs of the item itself: the supervisor's plans and decisions, Jev fallbacks, the checker. */
  itemRuns: Array<Attempt & { kind: string; role: string; label: string | null }>;
  /** Every agent run's time added up (runs of parallel tasks overlap, so this can exceed totalMs). */
  agentMs: number;
};

const ms = (a: Date, b: Date) => Math.max(0, b.getTime() - a.getTime());

function attemptOf(r: TimingInput['runs'][number], now: Date): Attempt {
  const open = r.status === 'running' && !r.endedAt;
  return {
    runId: r.id,
    status: r.status,
    start: r.startedAt?.toISOString() ?? null,
    ms: r.startedAt ? ms(r.startedAt, r.endedAt ?? now) : 0,
    open,
    wrapUp: r.wrapUp ?? null,
  };
}

export function pdcaTiming(i: TimingInput): WorkItemTiming {
  const now = i.now;
  const byPhase: Record<PdcaPhase, number> = { Plan: 0, Do: 0, Check: 0, Act: 0, Wait: 0 };
  let personMs = 0;
  const spans: Span[] = [];
  // Item spans: from creation in `received` (or the first event's `from`), one per state until the next event.
  let state = i.itemEvents[0]?.from ?? i.item.state;
  let since = i.item.createdAt;
  const close = (until: Date, open: boolean) => {
    if (TERMINAL.has(state)) return;
    const p = ITEM_PHASE[state] ?? { phase: 'Wait' as const };
    const d = ms(since, until);
    byPhase[p.phase] += d;
    if (p.person) personMs += d;
    spans.push({ state, phase: p.phase, person: !!p.person, start: since.toISOString(), ms: d, open });
  };
  for (const e of i.itemEvents) {
    close(e.at, false);
    state = e.to;
    since = e.at;
  }
  const open = !TERMINAL.has(state);
  close(now, true);
  const end = open ? now : (i.itemEvents.at(-1)?.at ?? now);

  const tasks: TaskTiming[] = i.tasks.map((t) => {
    const events = i.taskEvents.filter((e) => e.taskId === t.id);
    const cycles = new Map<number, CycleTiming>();
    const cyc = (n: number) => {
      let c = cycles.get(n);
      if (!c) {
        c = { cycle: n, ms: 0, byPhase: {}, attempts: [] };
        cycles.set(n, c);
      }
      return c;
    };
    let s = events[0]?.from ?? t.state;
    let at = t.createdAt;
    let cycle = 1;
    let total = 0;
    const add = (until: Date) => {
      if (TERMINAL.has(s)) return;
      const p = TASK_PHASE[s] ?? { phase: 'Wait' as const };
      const d = ms(at, until);
      const c = cyc(cycle);
      c.ms += d;
      c.byPhase[p.phase] = (c.byPhase[p.phase] ?? 0) + d;
      total += d;
    };
    for (const e of events) {
      add(e.at);
      s = e.to;
      at = e.at;
      cycle = e.cycle;
    }
    add(now);
    const runs = i.runs.filter((r) => r.taskId === t.id);
    for (const r of runs) cyc(r.cycle ?? 1).attempts.push(attemptOf(r, now));
    for (const c of cycles.values()) c.attempts.sort((a, b) => (a.start ?? '').localeCompare(b.start ?? ''));
    return {
      key: t.key,
      role: t.role,
      state: t.state,
      ms: total,
      agentMs: runs.reduce((n, r) => n + attemptOf(r, now).ms, 0),
      cycles: [...cycles.values()].sort((a, b) => a.cycle - b.cycle),
    };
  });

  const itemRuns = i.runs
    .filter((r) => r.taskId === null)
    .map((r) => ({ ...attemptOf(r, now), kind: r.kind, role: r.role, label: r.label ?? null }))
    .sort((a, b) => (a.start ?? '').localeCompare(b.start ?? ''));
  return {
    totalMs: ms(i.item.createdAt, end),
    open,
    byPhase,
    personMs,
    spans,
    tasks,
    itemRuns,
    agentMs: i.runs.reduce((n, r) => n + attemptOf(r, now).ms, 0),
  };
}

/** `1h 05m`, `12m 30s`, `45s`: a duration for people. */
export function formatDuration(totalMs: number): string {
  const s = Math.round(totalMs / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${String(m % 60).padStart(2, '0')}m`;
}
