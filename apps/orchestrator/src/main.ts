import { type Mode, createApp } from './app';
import { loadEnv } from './env';
import { guardProcess } from './logger';

export function parseMode(argv: string[]): Mode {
  const flag = argv.find((a) => a.startsWith('--mode='));
  const mode = flag ? flag.slice('--mode='.length) : 'all';
  if (mode !== 'all' && mode !== 'api' && mode !== 'worker') throw new Error(`Unknown --mode=${mode}`);
  return mode;
}

async function main(): Promise<void> {
  const env = loadEnv();
  const mode = parseMode(process.argv.slice(2));
  const app = await createApp(env);
  guardProcess(app.ctx.logger);
  await app.start(mode);
  app.ctx.logger.info({ mode, bind: env.FACTORY_BIND }, 'orchestrator started');
  const stop = async (signal: string) => {
    app.ctx.logger.info({ signal }, 'shutting down');
    await app.stop();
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
