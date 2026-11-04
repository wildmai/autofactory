// docs/decisions/0016: the setup wizard's environment checks and the Logs screen.
import { bindings, eq, projects } from '@factory/db';
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context';
import { type EnvCheck, redactUrl, runDoctor } from '../doctor';
import { type LogRecord, levelValue } from '../logger';

const CHECKS_TTL_MS = 30_000;

export function registerSystemApi(app: FastifyInstance, ctx: AppContext, version: string): void {
  let cached: { at: number; checks: EnvCheck[] } | null = null;

  app.get('/api/system', async (req) => {
    const refresh = (req.query as { refresh?: string }).refresh === '1';
    if (refresh || !cached || Date.now() - cached.at > CHECKS_TTL_MS) {
      const github = (
        await ctx.db.select({ id: bindings.id }).from(bindings).where(eq(bindings.provider, 'github'))
      ).length;
      const docker = (await ctx.db.select({ config: projects.config }).from(projects)).some(
        (p) => (p.config as { sandbox?: { mode?: string } }).sandbox?.mode === 'docker',
      );
      // The database answered this request, so it is not re-checked here.
      cached = { at: Date.now(), checks: await runDoctor({ github: github > 0, docker }) };
    }
    return {
      version,
      node: process.versions.node,
      home: ctx.env.FACTORY_HOME,
      configDir: ctx.registry.configDir,
      database: redactUrl(ctx.env.DATABASE_URL),
      publicUrl: ctx.env.FACTORY_PUBLIC_URL ?? null,
      logs: {
        level: ctx.env.LOG_LEVEL,
        format: ctx.env.FACTORY_LOG_FORMAT,
        file: ctx.env.FACTORY_LOG_FILE ?? null,
      },
      harnesses: ctx.harnessVersions,
      /** Docs/decisions/0054: whether this factory has a Feishu bot (FACTORY_FEISHU_CLI); Settings shows it. */
      channels: { feishu: ctx.lark !== null },
      checks: cached.checks,
    };
  });

  app.get('/api/logs', async (req) => {
    const q = req.query as { level?: string; q?: string; limit?: string; after?: string };
    return ctx.logs.list({
      minLevel: levelValue(q.level),
      q: q.q || undefined,
      after: Number(q.after) || 0,
      limit: Math.min(Number(q.limit) || 500, ctx.logs.capacity),
    });
  });

  app.get('/api/logs/stream', async (req, reply) => {
    const q = req.query as { level?: string; q?: string; after?: string };
    const minLevel = levelValue(q.level);
    const text = q.q?.toLowerCase();
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    // Flushes the headers now instead of at the first record or heartbeat.
    reply.raw.write(': connected\n\n');
    const send = (r: LogRecord) => {
      if (r.level < minLevel || (text && !JSON.stringify(r).toLowerCase().includes(text))) return;
      reply.raw.write(`id: ${r.seq}\nevent: log\ndata: ${JSON.stringify(r)}\n\n`);
    };
    const after = Number(req.headers['last-event-id'] ?? q.after) || 0;
    if (after) for (const r of ctx.logs.list({ after })) send(r);
    const unsubscribe = ctx.logs.subscribe(send);
    const heartbeat = setInterval(() => reply.raw.write(': ping\n\n'), 15_000);
    req.raw.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
    return reply;
  });
}
