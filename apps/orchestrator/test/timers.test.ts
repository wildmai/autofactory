// Docs/decisions/0083: which reports set a timer, and how long a wait may be.
import { describe, expect, it } from 'vitest';
import { MAX_WAIT_MINUTES, MIN_WAIT_MINUTES, waitOf } from '../src/timers';

describe('the wait a report asks for', () => {
  const blocked = (wait: unknown) => ({ status: 'blocked', wait });

  it('counts only on a blocked report with minutes and a reason', () => {
    expect(waitOf(blocked({ minutes: 30, reason: 'CI on #42 is running' }))).toEqual({
      minutes: 30,
      reason: 'CI on #42 is running',
    });
    expect(waitOf({ status: 'done', wait: { minutes: 30, reason: 'r' } })).toBeNull();
    expect(waitOf({ status: 'partial', wait: { minutes: 30, reason: 'r' } })).toBeNull();
    expect(waitOf(blocked(null))).toBeNull();
    expect(waitOf(blocked({ minutes: 30, reason: '   ' }))).toBeNull();
    expect(waitOf(blocked({ minutes: 'soon', reason: 'r' }))).toBeNull();
    expect(waitOf(null)).toBeNull();
  });

  it('holds minutes between five and a day, and cuts a long reason', () => {
    expect(waitOf(blocked({ minutes: 1, reason: 'r' }))!.minutes).toBe(MIN_WAIT_MINUTES);
    expect(waitOf(blocked({ minutes: 10_000, reason: 'r' }))!.minutes).toBe(MAX_WAIT_MINUTES);
    expect(waitOf(blocked({ minutes: 12.6, reason: 'r' }))!.minutes).toBe(13);
    expect(waitOf(blocked({ minutes: 60, reason: `a  ${'x'.repeat(400)}` }))!.reason).toHaveLength(300);
  });
});
