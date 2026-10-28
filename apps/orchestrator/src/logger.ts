import { pino } from 'pino';
import pretty from 'pino-pretty';

export type Logger = pino.Logger;

export type LogFormat = 'json' | 'pretty';

export type LogOptions = {
  /** stdout format (section 15 default: JSON; docs/decisions/0016 adds pretty). */
  format?: LogFormat;
  /** Also append JSON lines to this file. */
  file?: string | null;
  /** Also keep recent records for the console's Logs screen. */
  buffer?: LogBuffer | null;
  /** Write to stdout (default true); tests and the console e2e stack only keep the buffer. */
  stdout?: boolean;
  /** Colors in pretty output; defaults to whether stdout is a terminal. */
  colorize?: boolean;
};

export type LogRecord = {
  seq: number;
  time: string;
  level: number;
  levelName: string;
  msg: string;
  [field: string]: unknown;
};

const LEVEL_NAMES: Record<number, string> = {
  10: 'trace',
  20: 'debug',
  30: 'info',
  40: 'warn',
  50: 'error',
  60: 'fatal',
};

/** The last `capacity` log records in memory, with listeners for the live Logs stream. */
export class LogBuffer {
  private readonly records: LogRecord[] = [];
  private readonly listeners = new Set<(r: LogRecord) => void>();
  private seq = 0;

  constructor(readonly capacity = 2000) {}

  /** pino stream interface: one JSON line per call. */
  write(line: string): void {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      parsed = { level: 30, msg: line.trim() };
    }
    const level = typeof parsed.level === 'number' ? parsed.level : 30;
    const record: LogRecord = {
      ...parsed,
      seq: ++this.seq,
      time: typeof parsed.time === 'string' ? parsed.time : new Date().toISOString(),
      level,
      levelName: LEVEL_NAMES[level] ?? String(level),
      msg: typeof parsed.msg === 'string' ? parsed.msg : '',
    };
    this.records.push(record);
    if (this.records.length > this.capacity) this.records.splice(0, this.records.length - this.capacity);
    for (const l of this.listeners) l(record);
  }

  /** Newest last; `after` resumes from a seq, `q` matches the message and fields as text. */
  list(opts: { minLevel?: number; q?: string; after?: number; limit?: number } = {}): LogRecord[] {
    const q = opts.q?.toLowerCase();
    const out = this.records.filter(
      (r) =>
        r.level >= (opts.minLevel ?? 0) &&
        r.seq > (opts.after ?? 0) &&
        (!q || JSON.stringify(r).toLowerCase().includes(q)),
    );
    return opts.limit ? out.slice(-opts.limit) : out;
  }

  subscribe(fn: (r: LogRecord) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}

export function levelValue(name: string | undefined): number {
  if (!name) return 0;
  const hit = Object.entries(LEVEL_NAMES).find(([, n]) => n === name);
  return hit ? Number(hit[0]) : 0;
}

/** Logs to stdout (JSON or pretty), optionally a JSON-lines file and a LogBuffer; child loggers carry ids. */
export function createLogger(level: string, opts: LogOptions = {}): Logger {
  const base = {
    level,
    base: { service: 'orchestrator' },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: ['token', '*.token', 'headers.authorization', '*.headers.authorization'],
      censor: '***',
    },
  };
  if (level === 'silent') return pino(base);
  const streams: pino.StreamEntry[] = [];
  if (opts.stdout !== false)
    streams.push({
      level: level as pino.Level,
      stream:
        opts.format === 'pretty'
          ? pretty({
              colorize: opts.colorize ?? process.stdout.isTTY === true,
              sync: true,
              translateTime: 'SYS:HH:MM:ss',
              ignore: 'pid,hostname,service',
            })
          : process.stdout,
    });
  if (opts.file)
    streams.push({
      level: level as pino.Level,
      stream: pino.destination({ dest: opts.file, mkdir: true, sync: true, mode: 0o600 }),
    });
  if (opts.buffer) streams.push({ level: level as pino.Level, stream: opts.buffer });
  return pino(base, pino.multistream(streams));
}

let guarded = false;
/**
 * Docs/decisions/0034: the long-running factory logs a stray rejection or exception and keeps going instead of
 * exiting, which would end every run in the process. Work items, runs and jobs live in the database, and the next
 * poll resumes whatever the failure stopped (0033). Installed once, by the process entry points only.
 */
export function guardProcess(logger: Logger): void {
  if (guarded) return;
  guarded = true;
  process.on('unhandledRejection', (reason) => {
    logger.error({ err: reason }, 'unhandled rejection; the factory keeps running');
  });
  process.on('uncaughtException', (err) => {
    logger.error({ err }, 'uncaught exception; the factory keeps running');
  });
}
