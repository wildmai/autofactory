import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';

const EnvSchema = z.object({
  DATABASE_URL: z.string().min(1),
  FACTORY_SECRET_KEY: z.string().min(1),
  FACTORY_ADMIN_TOKEN: z.string().min(1),
  FACTORY_HOME: z.string().default(join(homedir(), '.factory')),
  FACTORY_PUBLIC_URL: z.string().url().optional(),
  FACTORY_BIND: z.string().default('127.0.0.1:7300'),
  JEV_API_KEY: z.string().optional(),
  ANTHROPIC_API_KEY: z.string().optional(),
  CODEX_API_KEY: z.string().optional(),
  FACTORY_FAKE_HARNESS: z.string().optional(),
  FACTORY_FAKE_JEV_URL: z.string().optional(),
  FACTORY_CONSOLE_DIR: z.string().optional(),
  /** Container workspaces (section 14): runner image, its egress-only network and proxy, docker or podman. */
  FACTORY_RUNNER_IMAGE: z.string().optional(),
  FACTORY_RUNNER_NETWORK: z.string().default('factory-egress'),
  FACTORY_RUNNER_PROXY: z.string().optional(),
  FACTORY_CONTAINER_RUNTIME: z.string().default('docker'),
  /** Notifications (section 16): a webhook taking JSON `{ text }`, and/or SMTP with one recipient. */
  FACTORY_NOTIFY_WEBHOOK: z.string().url().optional(),
  FACTORY_SMTP_URL: z.string().optional(),
  FACTORY_NOTIFY_EMAIL: z.string().optional(),
  FACTORY_NOTIFY_FROM: z.string().optional(),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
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
