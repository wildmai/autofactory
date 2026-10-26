// `factory logs [-f]`: the log file the running factory writes, readable or as JSON lines.
import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { levelValue } from '@factory/orchestrator/logger';
import pretty from 'pino-pretty';

export type LogsOptions = {
  file: string;
  follow?: boolean;
  lines?: number;
  json?: boolean;
  level?: string;
  write?: (s: string) => void;
  /** Stops following (tests); Ctrl+C otherwise. */
  signal?: AbortSignal;
};

/** Turns raw log lines into output lines: level-filtered, pretty unless json. */
export function logFormatter(
  o: Pick<LogsOptions, 'json' | 'level'>,
  colorize = false,
): (line: string) => string | null {
  const min = levelValue(o.level);
  const fmt = pretty.prettyFactory({
    colorize,
    translateTime: 'SYS:yyyy-mm-dd HH:MM:ss',
    ignore: 'pid,hostname,service',
  });
  return (line) => {
    if (!line.trim()) return null;
    let rec: { level?: number } | null = null;
    try {
      rec = JSON.parse(line) as { level?: number };
    } catch {
      return line;
    }
    if ((rec.level ?? 30) < min) return null;
    return o.json ? line : fmt(rec).replace(/\n$/, '');
  };
}

function readFrom(file: string, from: number): { text: string; end: number } {
  const size = statSync(file).size;
  const start = size < from ? 0 : from; // rotated or truncated
  if (size === start) return { text: '', end: size };
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    return { text: buf.toString('utf8'), end: size };
  } finally {
    closeSync(fd);
  }
}

export async function runLogs(o: LogsOptions): Promise<void> {
  const write = o.write ?? ((s: string) => process.stdout.write(`${s}\n`));
  if (!existsSync(o.file)) {
    if (!o.follow) throw new Error(`No log file at ${o.file} yet; start the factory first.`);
  }
  const format = logFormatter(o, !o.json && process.stdout.isTTY === true);
  let pos = 0;
  let partial = '';
  const emit = (text: string, tail?: number) => {
    const lines = (partial + text).split('\n');
    partial = lines.pop() ?? '';
    const shown = lines.map(format).filter((l): l is string => l !== null);
    for (const l of tail === undefined ? shown : shown.slice(-tail)) write(l);
  };
  if (existsSync(o.file)) {
    const first = readFrom(o.file, 0);
    pos = first.end;
    emit(first.text, o.lines ?? 100);
  }
  if (!o.follow) return;
  await new Promise<void>((done) => {
    const timer = setInterval(() => {
      if (!existsSync(o.file)) return;
      const next = readFrom(o.file, pos);
      pos = next.end;
      if (next.text) emit(next.text);
    }, 300);
    o.signal?.addEventListener('abort', () => {
      clearInterval(timer);
      done();
    });
  });
}
