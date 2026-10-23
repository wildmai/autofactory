import { type Db, sql } from '@factory/db';
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import type { Logger } from '../logger';

export type ServerDeps = { db: Db; logger: Logger; version: string };

export async function buildServer(deps: ServerDeps): Promise<FastifyInstance> {
  const app = Fastify({ loggerInstance: deps.logger as FastifyBaseLogger, disableRequestLogging: true });

  app.get('/health', async (_req, reply) => {
    try {
      await deps.db.execute(sql`select 1`);
      return { ok: true, version: deps.version, db: 'ok' };
    } catch (err) {
      deps.logger.error({ err }, 'health check failed');
      return reply.code(503).send({ ok: false, version: deps.version, db: 'unreachable' });
    }
  });

  return app;
}
