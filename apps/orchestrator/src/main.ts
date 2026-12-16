import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { operatorClaudeDir } from '@factory/harness';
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
  // Docs/decisions/0072: `pnpm dev` writes the agent files as `factory start` does; FACTORY_CLAUDE_AGENT_FILES=0 stops
  // it. 0128: from a home other than ~/.factory only with FACTORY_CLAUDE_AGENT_FILES=1.
  const setting = process.env.FACTORY_CLAUDE_AGENT_FILES;
  const defaultHome = resolve(env.FACTORY_HOME) === resolve(homedir(), '.factory');
  const app = await createApp(env, {
    claudeAgentsDir:
      setting === '1' || (setting !== '0' && defaultHome) ? join(operatorClaudeDir(), 'agents') : null,
  });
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
