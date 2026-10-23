import { createDb, migrateUp } from '@factory/db';
import { loadEnv } from './env';
import { buildServer } from './http/server';
import { createLogger } from './logger';

export type Mode = 'all' | 'api' | 'worker';

export function parseMode(argv: string[]): Mode {
  const flag = argv.find((a) => a.startsWith('--mode='));
  const mode = flag ? flag.slice('--mode='.length) : 'all';
  if (mode !== 'all' && mode !== 'api' && mode !== 'worker') throw new Error(`Unknown --mode=${mode}`);
  return mode;
}

async function main(): Promise<void> {
  const env = loadEnv();
  const mode = parseMode(process.argv.slice(2));
  const logger = createLogger(env.LOG_LEVEL);
  const database = createDb(env.DATABASE_URL, { max: 10 });
  await migrateUp(database.db);

  const shutdown: Array<() => Promise<void>> = [];
  if (mode === 'all' || mode === 'api') {
    const app = await buildServer({ db: database.db, logger, version: '0.0.0' });
    await app.listen({ host: env.host, port: env.port });
    shutdown.push(() => app.close());
  }
  shutdown.push(() => database.close());
  logger.info({ mode }, 'orchestrator started');

  const stop = async (signal: string) => {
    logger.info({ signal }, 'shutting down');
    for (const fn of shutdown) await fn();
    process.exit(0);
  };
  process.once('SIGINT', () => void stop('SIGINT'));
  process.once('SIGTERM', () => void stop('SIGTERM'));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
