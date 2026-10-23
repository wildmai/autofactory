import type { HarnessEvent } from './types';

/**
 * Forwards at most `perSecond` events per second; extra events inside a window are dropped except
 * `result` and `error`, which always pass (section 8.4: at most 2 per second per run).
 */
export function throttleEvents(
  sink: (e: HarnessEvent) => void,
  perSecond = 2,
  now: () => number = Date.now,
): (e: HarnessEvent) => void {
  let windowStart = 0;
  let count = 0;
  return (e) => {
    const t = now();
    if (t - windowStart >= 1000) {
      windowStart = t;
      count = 0;
    }
    if (e.kind === 'result' || e.kind === 'error' || count < perSecond) {
      count++;
      sink(e);
    }
  };
}
