import { describe, expect, it } from 'vitest';
import { formatDuration, pdcaTiming } from '../src/timing';

// Docs/decisions/0066: elapsed time by PDCA phase, task, cycle and attempt.
const t0 = new Date('2026-11-10T10:00:00Z');
const at = (min: number) => new Date(t0.getTime() + min * 60_000);

describe('pdcaTiming', () => {
  it('splits a work item into its phases, tasks, cycles and attempts', () => {
    const r = pdcaTiming({
      item: { createdAt: t0, state: 'awaiting_approval' },
      itemEvents: [
        { at: at(1), from: 'received', to: 'triaging' },
        { at: at(2), from: 'triaging', to: 'planning' },
        { at: at(10), from: 'planning', to: 'in_progress' },
        { at: at(50), from: 'in_progress', to: 'accepting' },
        { at: at(70), from: 'accepting', to: 'awaiting_approval' },
      ],
      tasks: [{ id: 't1', key: 'fix', role: 'backend', state: 'accepted', cycle: 2, createdAt: at(10) }],
      taskEvents: [
        { taskId: 't1', at: at(10), from: 'pending', to: 'ready', cycle: 1 },
        { taskId: 't1', at: at(11), from: 'ready', to: 'running', cycle: 1 },
        { taskId: 't1', at: at(21), from: 'running', to: 'deciding', cycle: 1 }, // crashed
        { taskId: 't1', at: at(22), from: 'deciding', to: 'ready', cycle: 1 }, // retry, same cycle
        { taskId: 't1', at: at(22), from: 'ready', to: 'running', cycle: 1 },
        { taskId: 't1', at: at(30), from: 'running', to: 'checking', cycle: 1 },
        { taskId: 't1', at: at(33), from: 'checking', to: 'deciding', cycle: 1 },
        { taskId: 't1', at: at(34), from: 'deciding', to: 'ready', cycle: 2 }, // rework
        { taskId: 't1', at: at(35), from: 'ready', to: 'running', cycle: 2 },
        { taskId: 't1', at: at(45), from: 'running', to: 'checking', cycle: 2 },
        { taskId: 't1', at: at(48), from: 'checking', to: 'deciding', cycle: 2 },
        { taskId: 't1', at: at(50), from: 'deciding', to: 'accepted', cycle: 2 },
      ],
      runs: [
        {
          id: 's',
          taskId: null,
          kind: 'supervisor',
          role: 'supervisor',
          label: 'plan',
          cycle: null,
          status: 'succeeded',
          startedAt: at(2),
          endedAt: at(9),
        },
        {
          id: 'a',
          taskId: 't1',
          kind: 'worker',
          role: 'backend',
          cycle: 1,
          status: 'failed',
          startedAt: at(11),
          endedAt: at(21),
        },
        {
          id: 'b',
          taskId: 't1',
          kind: 'worker',
          role: 'backend',
          cycle: 1,
          status: 'succeeded',
          startedAt: at(22),
          endedAt: at(30),
          wrapUp: 'time is up',
        },
        {
          id: 'c',
          taskId: 't1',
          kind: 'worker',
          role: 'backend',
          cycle: 2,
          status: 'succeeded',
          startedAt: at(35),
          endedAt: at(45),
        },
        {
          id: 'k',
          taskId: null,
          kind: 'checker',
          role: 'checker',
          cycle: 1,
          status: 'succeeded',
          startedAt: at(52),
          endedAt: at(68),
        },
      ],
      now: at(90),
    });
    expect(r.open).toBe(true);
    expect(r.totalMs).toBe(90 * 60_000);
    expect(r.byPhase).toEqual({
      Plan: 10 * 60_000,
      Do: 40 * 60_000,
      Check: 20 * 60_000,
      Act: 20 * 60_000, // awaiting approval, still open
      Wait: 0,
    });
    expect(r.personMs).toBe(20 * 60_000);
    expect(r.spans.at(-1)).toMatchObject({ state: 'awaiting_approval', open: true, person: true });
    const [fix] = r.tasks;
    expect(fix!.ms).toBe(40 * 60_000);
    expect(fix!.agentMs).toBe(28 * 60_000);
    expect(fix!.cycles.map((c) => [c.cycle, c.ms / 60_000, c.attempts.length])).toEqual([
      [1, 24, 2],
      [2, 16, 1],
    ]);
    expect(fix!.cycles[0]!.byPhase).toEqual({
      Wait: 0,
      Queue: 1 * 60_000,
      Do: 18 * 60_000, // both attempts
      Check: 3 * 60_000,
      Act: 2 * 60_000, // the retry and the rework decisions
    });
    expect(fix!.cycles[0]!.attempts.map((a) => [a.status, a.wrapUp])).toEqual([
      ['failed', null],
      ['succeeded', 'time is up'],
    ]);
    expect(r.itemRuns.map((x) => [x.role, x.label, x.ms / 60_000])).toEqual([
      ['supervisor', 'plan', 7],
      ['checker', null, 16],
    ]);
    expect(r.agentMs).toBe(51 * 60_000);
  });

  it('stops the clock at the terminal state', () => {
    const r = pdcaTiming({
      item: { createdAt: t0, state: 'done' },
      itemEvents: [
        { at: at(5), from: 'received', to: 'triaging' },
        { at: at(6), from: 'triaging', to: 'rejected' },
      ],
      tasks: [],
      taskEvents: [],
      runs: [],
      now: at(500),
    });
    expect(r).toMatchObject({ open: false, totalMs: 6 * 60_000 });
    expect(r.byPhase.Plan).toBe(6 * 60_000);
  });

  it('formats durations for people', () => {
    expect(formatDuration(45_000)).toBe('45s');
    expect(formatDuration(750_000)).toBe('12m 30s');
    expect(formatDuration(3_900_000)).toBe('1h 05m');
  });
});
