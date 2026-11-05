// Docs/decisions/0060: one project's slow jobs never hold up another project's.
import { describe, expect, it } from 'vitest';
import { Lanes } from '../src/jobs/lanes';

const gate = () => {
  let open!: () => void;
  const p = new Promise<void>((r) => {
    open = r;
  });
  return { p, open };
};

describe('lanes', () => {
  it('runs other projects at once and queues a project behind its own job, in order', async () => {
    const lanes = new Lanes();
    const order: string[] = [];
    const a1 = gate();
    const first = lanes.run('checker:a', 1, async () => {
      order.push('a1 start');
      await a1.p;
      order.push('a1 end');
    });
    const second = lanes.run('checker:a', 1, async () => {
      order.push('a2');
    });
    const other = lanes.run('checker:b', 1, async () => {
      order.push('b1');
    });
    await other;
    expect(order).toEqual(['a1 start', 'b1']);
    expect(lanes.load('checker:a')).toEqual({ running: 1, waiting: 1 });
    a1.open();
    await Promise.all([first, second]);
    expect(order).toEqual(['a1 start', 'b1', 'a1 end', 'a2']);
    expect(lanes.load('checker:a')).toEqual({ running: 0, waiting: 0 });
  });

  it('lets a lane hold more than one job, and frees it when a job throws', async () => {
    const lanes = new Lanes();
    const g = gate();
    let running = 0;
    let most = 0;
    const job = () =>
      lanes.run('act:a', 2, async () => {
        running++;
        most = Math.max(most, running);
        await g.p;
        running--;
      });
    const all = [job(), job(), job()];
    await new Promise((r) => setTimeout(r, 10));
    expect(most).toBe(2);
    g.open();
    await Promise.all(all);
    await expect(lanes.run('act:a', 1, async () => Promise.reject(new Error('boom')))).rejects.toThrow(
      'boom',
    );
    expect(await lanes.run('act:a', 1, async () => 'free')).toBe('free');
  });
});
