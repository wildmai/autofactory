import { homedir } from 'node:os';
import { join } from 'node:path';
import { namedEnv, passthroughEnv } from '@factory/harness';
import type { FactoryConfig } from '@factory/registry';
import { z } from 'zod';

/** The same filtered execution inputs for TODO, task and integration checks. */
export function checkEnv(config: FactoryConfig): Record<string, string> {
  return { ...passthroughEnv(process.env), ...namedEnv(config.harnesses.env_passthrough) };
}

const EnvSchema = z.object({
  DATABASE_URL: z.string().min(1),
  FACTORY_SECRET_KEY: z.string().min(1),
  FACTORY_ADMIN_TOKEN: z.string().default(''),
  FACTORY_HOME: z.string().default(join(homedir(), '.factory')),
  FACTORY_PUBLIC_URL: z.string().url().optional(),
  /** docs/decisions/0017: seconds between reconcile polls per binding; the only pickup path without webhooks. */
  FACTORY_POLL_SECONDS: z.coerce.number().int().min(30).default(300),
  FACTORY_BIND: z.string().default('127.0.0.1:7300'),
  JEV_API_KEY: z.string().optional(),
  ANTHROPIC_API_KEY: z.string().optional(),
  CODEX_API_KEY: z.string().optional(),
  FACTORY_FAKE_HARNESS: z.string().optional(),
  FACTORY_FAKE_JEV_URL: z.string().optional(),
  FACTORY_CONSOLE_DIR: z.string().optional(),
  /** Docker sandbox (docs/decisions/0010): default runner image when a project names none, docker or podman. */
  FACTORY_RUNNER_IMAGE: z.string().default('factory-runner:local'),
  FACTORY_CONTAINER_RUNTIME: z.string().default('docker'),
  /** Notifications (section 16): a webhook taking JSON `{ text }`, and/or SMTP with one recipient. */
  FACTORY_NOTIFY_WEBHOOK: z.string().url().optional(),
  /** Docs/decisions/0054: the Feishu bot's lark-cli (a bot-only configuration and wrapper, as dsh-superagent uses). */
  FACTORY_FEISHU_CLI: z.string().optional(),
  // Docs/decisions/0072: `append` runs Claude Code with the role prompt appended instead of as its agent.
  FACTORY_CLAUDE_AGENTS_MODE: z.enum(['agent', 'append']).default('agent'),
  FACTORY_SMTP_URL: z.string().optional(),
  FACTORY_NOTIFY_EMAIL: z.string().optional(),
  FACTORY_NOTIFY_FROM: z.string().optional(),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  /** docs/decisions/0016: stdout format, an optional JSON-lines log file, and where seed content is read from. */
  FACTORY_LOG_FORMAT: z.enum(['json', 'pretty']).default('json'),
  FACTORY_LOG_FILE: z.string().optional(),
  FACTORY_CONFIG_DIR: z.string().optional(),
});

export type Env = z.infer<typeof EnvSchema> & { host: string; port: number };

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    const missing = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid environment: ${missing}`);
  }
  const home = parsed.data.FACTORY_HOME.replace(/^~(?=$|\/)/, homedir());
  const [host, portText] = splitBind(parsed.data.FACTORY_BIND);
  return { ...parsed.data, FACTORY_HOME: home, host, port: Number(portText) };
}

function splitBind(bind: string): [string, string] {
  const i = bind.lastIndexOf(':');
  if (i < 0) return ['127.0.0.1', bind];
  return [bind.slice(0, i), bind.slice(i + 1)];
}
