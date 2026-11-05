// Docs/decisions/0059: computation, state and environment apart, under a watchdog. State lives only in Postgres, so a
// process can die at any moment and resume from it; what the process depends on is probed, healed when the factory
// can heal it, and when it cannot, the process exits so the service manager one level up starts it again clean.
import { type Db, appendEvent, projects, sql } from '@factory/db';
import type { Logger } from './logger';

export type Probe = {
  name: string;
  /** Throws when the part is unhealthy. */
  check(): Promise<void>;
  /** Tries to bring the part back (restart the embedded database, say). Called at most once per interval. */
  heal?(): Promise<void>;
  /** How long the part may stay down before the watchdog gives up on it. */
  giveUpAfterMs: number;
};

export type WatchdogOptions = {
  intervalMs?: number;
  /** Default: log and exit(1), so systemd (or another supervisor) restarts the process. */
  onGiveUp?: (probe: string, err: unknown) => void;
  now?: () => number;
  /** Wakes the console's live streams after a watchdog event. */
  notify?: () => void;
};

export class Watchdog {
  private readonly downSince = new Map<string, number>();
  private timer: NodeJS.Timeout | null = null;
  private busy = false;

  constructor(
    private readonly probes: Probe[],
    private readonly logger: Logger,
    private readonly db: Db | null,
    private readonly opts: WatchdogOptions = {},
  ) {}

  start(): void {
    this.timer = setInterval(() => void this.tick(), this.opts.intervalMs ?? 15_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One round of every probe; returns the names that are down after it. */
  async tick(): Promise<string[]> {
    if (this.busy) return [...this.downSince.keys()];
    this.busy = true;
    try {
      for (const p of this.probes) await this.probe(p);
      return [...this.downSince.keys()];
    } finally {
      this.busy = false;
    }
  }

  private async probe(p: Probe): Promise<void> {
    const now = this.opts.now?.() ?? Date.now();
    try {
      await p.check();
      const since = this.downSince.get(p.name);
      if (since !== undefined) {
        this.downSince.delete(p.name);
        this.logger.info({ probe: p.name, down_ms: now - since }, 'watchdog: recovered');
        await this.record('watchdog.recovered', { probe: p.name, down_ms: now - since });
      }
      return;
    } catch (err) {
      const since = this.downSince.get(p.name) ?? now;
      if (!this.downSince.has(p.name)) {
        this.downSince.set(p.name, now);
        this.logger.warn({ err, probe: p.name }, 'watchdog: probe failed');
      }
      if (now - since >= p.giveUpAfterMs) {
        this.logger.fatal({ err, probe: p.name, down_ms: now - since }, 'watchdog: giving up');
        (this.opts.onGiveUp ?? defaultGiveUp)(p.name, err);
        return;
      }
      if (!p.heal) return;
      try {
        await p.heal();
        // Whether it worked shows on the next round (`watchdog: recovered`).
        this.logger.info({ probe: p.name }, 'watchdog: heal ran');
        await this.record('watchdog.healed', { probe: p.name });
      } catch (healErr) {
        this.logger.warn({ err: healErr, probe: p.name }, 'watchdog: heal failed');
      }
    }
  }

  /** On every project's stream, so each console sees it. Best effort: the database may be the part that is down. */
  private async record(type: string, data: Record<string, unknown>): Promise<void> {
    if (!this.db) return;
    const db = this.db;
    try {
      for (const p of await db.select({ id: projects.id }).from(projects))
        await appendEvent(db, { projectId: p.id, type, data });
      this.opts.notify?.();
    } catch {
      // Logged above already.
    }
  }
}

function defaultGiveUp(): void {
  // The process holds nothing that is not in the database; the service manager starts it again.
  process.exit(1);
}

/** The database probe: `select 1`, with the heal the host provides (the CLI restarts its embedded Postgres). */
export function databaseProbe(db: Db, heal?: () => Promise<void>, giveUpAfterMs = 120_000): Probe {
  return {
    name: 'database',
    check: async () => {
      await db.execute(sql`select 1`);
    },
    ...(heal ? { heal } : {}),
    giveUpAfterMs,
  };
}
