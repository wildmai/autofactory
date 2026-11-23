// Embedded PostgreSQL 16 for `factory start` without a database URL (docs/decisions/0016). The binaries come
// from the @embedded-postgres/<platform> package; pg_ctl runs the server detached, so a server left behind by a
// crashed CLI is found again and reused.
import { execFile, spawn } from 'node:child_process';
import {
  constants,
  accessSync,
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { arch, platform } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';

type Binaries = { initdb: string; pg_ctl: string; postgres: string };

export type EmbeddedPostgresOptions = {
  dataDir: string;
  port: number;
  password: string;
  logFile: string;
  user?: string;
  database?: string;
};

export type EmbeddedPostgres = {
  url: string;
  /** The server was already running (left by an earlier CLI that did not stop it). */
  reused: boolean;
  stop(): Promise<void>;
};

export function platformPackage(p: string = platform(), a: string = arch()): string {
  return `@embedded-postgres/${p === 'win32' ? 'windows' : p}-${a}`;
}

async function binaries(): Promise<Binaries> {
  const name = platformPackage();
  try {
    return (await import(name)) as Binaries;
  } catch {
    throw new Error(
      `No embedded Postgres for ${platform()}-${arch()} (${name} is not installed). Set FACTORY_DATABASE_URL to a PostgreSQL 16 database instead.`,
    );
  }
}

function run(bin: string, args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: 120_000, windowsHide: true }, (err, stdout, stderr) =>
      resolve({
        code: err ? ((err as { code?: number }).code ?? 1) : 0,
        out: `${stdout}${stderr}`.trim(),
      }),
    );
  });
}

async function startServer(bin: string, args: string[], logFile: string): Promise<void> {
  if (platform() !== 'win32') {
    const r = await run(bin, [...args, '-l', logFile]);
    if (r.code !== 0) throw new Error(`Postgres did not start (see ${logFile}): ${r.out.slice(-1000)}`);
    return;
  }

  // Windows Postgres inherits pg_ctl's handles. Give it the log file directly, without -l reopening it,
  // and a separate console so Ctrl+C lets the factory drain its workers before stopping the database.
  const fd = openSync(logFile, 'a');
  try {
    const child = spawn(bin, [...args, '-s'], {
      detached: true,
      windowsHide: true,
      stdio: ['ignore', fd, fd],
      timeout: 120_000,
    });
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => {
        if (code === 0) resolve();
        else reject(new Error(`pg_ctl ${signal ? `received ${signal}` : `exited with code ${code}`}`));
      });
    });
  } catch (err) {
    throw new Error(`Postgres did not start (see ${logFile}): ${String(err)}`, { cause: err });
  } finally {
    closeSync(fd);
  }
}

function ensureExecutable(file: string): void {
  try {
    accessSync(file, constants.X_OK);
  } catch {
    chmodSync(file, 0o755);
  }
}

export async function startEmbeddedPostgres(o: EmbeddedPostgresOptions): Promise<EmbeddedPostgres> {
  const user = o.user ?? 'factory';
  const database = o.database ?? 'factory';
  const bin = await binaries();
  for (const b of [bin.initdb, bin.pg_ctl, bin.postgres]) ensureExecutable(b);

  if (!existsSync(join(o.dataDir, 'PG_VERSION'))) {
    mkdirSync(o.dataDir, { recursive: true, mode: 0o700 });
    const pwfile = join(o.dataDir, '..', `.pgpass-init-${process.pid}`);
    writeFileSync(pwfile, o.password, { mode: 0o600 });
    try {
      const r = await run(bin.initdb, [
        '-D',
        o.dataDir,
        '-U',
        user,
        `--pwfile=${pwfile}`,
        '--auth=scram-sha-256',
        '--encoding=UTF8',
        '--no-locale',
      ]);
      if (r.code !== 0) throw new Error(`initdb failed: ${r.out.slice(-1000)}`);
    } finally {
      rmSync(pwfile, { force: true });
    }
    // TCP on localhost only; no Unix socket (the packaged binaries default to a system directory).
    writeFileSync(
      join(o.dataDir, 'postgresql.auto.conf'),
      "listen_addresses = '127.0.0.1'\nunix_socket_directories = ''\nshared_buffers = '64MB'\nmax_connections = 50\n",
    );
  }

  const running = (await run(bin.pg_ctl, ['status', '-D', o.dataDir])).code === 0;
  if (!running) {
    mkdirSync(join(o.logFile, '..'), { recursive: true });
    await startServer(
      bin.pg_ctl,
      ['start', '-D', o.dataDir, '-w', '-t', '60', '-o', `-p ${o.port}`],
      o.logFile,
    );
  }

  const base = `postgres://${user}:${encodeURIComponent(o.password)}@127.0.0.1:${o.port}`;
  const admin = new pg.Client({ connectionString: `${base}/postgres` });
  await admin.connect();
  try {
    const exists = await admin.query('select 1 from pg_database where datname = $1', [database]);
    if (!exists.rowCount) await admin.query(`create database "${database}"`);
  } finally {
    await admin.end();
  }

  return {
    url: `${base}/${database}`,
    reused: running,
    stop: () => stopEmbeddedPostgres(o.dataDir),
  };
}

/** Stops the server on this data folder if one is running; without a pid file the binaries are not needed. */
export async function stopEmbeddedPostgres(dataDir: string): Promise<void> {
  if (!existsSync(join(dataDir, 'postmaster.pid'))) return;
  const bin = await binaries();
  if ((await run(bin.pg_ctl, ['status', '-D', dataDir])).code !== 0) return;
  const r = await run(bin.pg_ctl, ['stop', '-D', dataDir, '-m', 'fast', '-w', '-t', '60']);
  if (r.code !== 0) throw new Error(`Postgres did not stop: ${r.out}`);
}
