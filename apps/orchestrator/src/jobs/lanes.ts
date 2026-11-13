// Docs/decisions/0060: a lane per project. One instance serves every project (0057), so a queue that ran one job at a
// time for all of them let one project's 20-minute check hold up every other project. These queues now run several
// jobs at once, and a lane keeps each project to its own share: a job waits only for its own project's earlier jobs.
// In process: one worker process per database is assumed until runs get leases (0059, phase 3).

export class Lanes {
  private readonly running = new Map<string, number>();
  private readonly waiting = new Map<string, Array<() => void>>();

  /** Runs `fn` once fewer than `capacity` jobs hold the lane `key`. */
  async run<T>(key: string, capacity: number, fn: () => Promise<T>): Promise<T> {
    while ((this.running.get(key) ?? 0) >= capacity)
      await new Promise<void>((resolve) =>
        this.waiting.set(key, [...(this.waiting.get(key) ?? []), resolve]),
      );
    this.running.set(key, (this.running.get(key) ?? 0) + 1);
    try {
      return await fn();
    } finally {
      const n = (this.running.get(key) ?? 1) - 1;
      if (n) this.running.set(key, n);
      else this.running.delete(key);
      const queue = this.waiting.get(key);
      const next = queue?.shift();
      if (queue && !queue.length) this.waiting.delete(key);
      next?.();
    }
  }

  /** Jobs holding or waiting for a lane, for the log and tests. */
  load(key: string): { running: number; waiting: number } {
    return { running: this.running.get(key) ?? 0, waiting: this.waiting.get(key)?.length ?? 0 };
  }
}

/**
 * Each queue's lanes: how many jobs it runs at once across projects, and how many of them one project may hold.
 * The other queues keep their single global concurrency.
 */
export const LANED = {
  checker: { concurrency: 6, perProject: 1 },
  analyst: { concurrency: 6, perProject: 2 },
  integrate: { concurrency: 6, perProject: 1 },
  act: { concurrency: 8, perProject: 3 },
  // Docs/decisions/0077: one project's long test suite no longer holds up every other project's checks.
  checks: { concurrency: 6, perProject: 2 },
} as const;
