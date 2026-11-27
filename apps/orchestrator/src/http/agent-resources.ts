import { type Db, roleVersions, roles, sql, withTx } from '@factory/db';
import {
  AgentResourceError,
  McpFileSchema,
  addAgentMcp,
  addAgentSkill,
  deleteAgentResource,
  importAgentSkill,
  listAgentSkills,
  loadMcpServers,
  loadSkills,
  resourceName,
} from '@factory/registry';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../context';

const Harness = z.enum(['claude_code', 'codex']);
const Name = z
  .string()
  .refine(resourceName, 'Use letters, numbers, hyphens or underscores in resource names');
const SkillWrite = z.union([
  z.object({ name: Name, harness: Harness }),
  z.object({
    name: Name,
    files: z
      .array(
        z.object({
          path: z.string().min(1),
          content: z.string(),
          encoding: z.literal('base64').optional(),
        }),
      )
      .min(1),
  }),
]);
const McpWrite = z.union([
  McpFileSchema.extend({ name: Name }),
  z.object({ mcpServers: z.record(Name, McpFileSchema) }),
]);

/** Serializes catalog mutations with the draft validation that references them. */
export function withAgentResources<T>(ctx: AppContext, fn: (db: Db) => Promise<T> | T): Promise<T> {
  return withTx(ctx.database.pool, async ({ db }) => {
    await db.execute(sql`select pg_advisory_xact_lock(hashtext('factory-agent-resources'))`);
    return fn(db);
  });
}

function resourceError(reply: FastifyReply, err: unknown) {
  if (err instanceof AgentResourceError) return reply.code(err.status).send({ error: err.message });
  throw err;
}

export function registerAgentResources(app: FastifyInstance, ctx: AppContext) {
  const { configDir } = ctx.registry;
  app.get('/api/skills', async (req, reply) => {
    const { harness } = req.query as { harness?: string };
    if (harness === undefined) {
      return [...loadSkills(configDir).values()].map(({ name, description, source, sha256 }) => ({
        name,
        description,
        source,
        sha256,
      }));
    }
    const kind = Harness.safeParse(harness);
    if (!kind.success) return reply.code(400).send({ error: 'Unknown harness' });
    return listAgentSkills(configDir, kind.data);
  });

  app.get('/api/mcp-servers', async () =>
    [...loadMcpServers(configDir).values()].map(({ name, description, command }) => ({
      name,
      description,
      command,
    })),
  );

  app.post('/api/skills', { bodyLimit: 20 * 1024 * 1024 }, async (req, reply) => {
    const body = SkillWrite.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]!.message });
    const { data } = body;
    try {
      await withAgentResources(ctx, () => {
        if ('harness' in data) importAgentSkill(configDir, data.harness, data.name);
        else addAgentSkill(configDir, data.name, data.files);
      });
      ctx.logger.info({ skill: data.name }, 'skill added to the registry');
      return reply.code(201).send({ name: data.name });
    } catch (err) {
      return resourceError(reply, err);
    }
  });

  app.post('/api/mcp-servers', async (req, reply) => {
    const body = McpWrite.safeParse(req.body);
    if (!body.success) {
      return reply
        .code(400)
        .send({ error: 'Provide named stdio MCP servers with a command, optional args and optional env' });
    }
    const entries =
      'mcpServers' in body.data
        ? Object.entries(body.data.mcpServers)
        : [[body.data.name, McpFileSchema.parse(body.data)] as const];
    if (!entries.length) return reply.code(400).send({ error: 'No MCP servers to import' });
    try {
      await withAgentResources(ctx, () =>
        addAgentMcp(
          configDir,
          entries.map(([name, server]) => [name, server]),
        ),
      );
      const names = entries.map(([name]) => name);
      ctx.logger.info({ servers: names }, 'MCP servers added to the registry');
      return reply.code(201).send({ names });
    } catch (err) {
      return resourceError(reply, err);
    }
  });

  for (const [path, kind, field] of [
    ['/api/skills', 'skills', 'skills'],
    ['/api/mcp-servers', 'mcp', 'mcp_servers'],
  ] as const) {
    app.delete<{ Params: { name: string } }>(`${path}/:name`, async (req, reply) => {
      const { name } = req.params;
      if (!resourceName(name)) return reply.code(400).send({ error: 'Invalid resource name' });
      try {
        await withAgentResources(ctx, async (db) => {
          const references = await db
            .select({
              roleId: roleVersions.roleId,
              current: sql<boolean>`${roleVersions.version} = ${roles.currentVersion}`,
              draft: sql<boolean>`not ${roleVersions.published} and ${roleVersions.version} > ${roles.currentVersion}`,
            })
            .from(roleVersions)
            .innerJoin(roles, sql`${roles.id} = ${roleVersions.roleId}`)
            .where(sql`${roleVersions.spec}->${field}::text @> ${JSON.stringify([name])}::jsonb`);
          const usedBy = [
            ...new Set(
              references.filter(({ current, draft }) => current || draft).map(({ roleId }) => roleId),
            ),
          ];
          if (usedBy.length) {
            throw new AgentResourceError(
              `Remove ${name} from the current versions or drafts of ${usedBy.join(', ')} before deleting.`,
              409,
            );
          }
          deleteAgentResource(configDir, kind, name, references.length > 0);
        });
        ctx.logger.info({ kind, name }, 'resource removed from the registry');
        return { deleted: true };
      } catch (err) {
        return resourceError(reply, err);
      }
    });
  }
}
