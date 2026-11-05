// Docs/decisions/0058: the console as a channel. Opening an issue and replying on a work item go through the same
// conversation as a Feishu message or an issue comment; the routes only validate and hand over.
import { eq, projects, workItems } from '@factory/db';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { ConsoleInputError, askFromConsole, replyFromConsole, submitIssue } from '../channels/console';
import type { AppContext } from '../context';
import { conversationOf, projectConversation } from '../conversation';

const IssueBody = z.object({
  title: z.string(),
  body: z.string().max(65_000).default(''),
  /** The form's own id for this submission: a retry opens one issue. */
  requestId: z.string().uuid().optional(),
});
const MessageBody = z.object({
  text: z.string().max(65_000),
  messageId: z.string().uuid().optional(),
});

function fail(reply: FastifyReply, err: unknown) {
  if (err instanceof ConsoleInputError) return reply.code(err.status).send({ error: err.message });
  throw err;
}

export function registerConversationApi(app: FastifyInstance, ctx: AppContext): void {
  app.post('/api/projects/:id/issues', async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = IssueBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'body must be { title, body?, requestId? }' });
    const [project] = await ctx.db.select({ id: projects.id }).from(projects).where(eq(projects.id, id));
    if (!project) return reply.code(404).send({ error: 'project not found' });
    try {
      return reply.code(202).send(await submitIssue(ctx, id, body.data));
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get('/api/work-items/:id/conversation', async (req) =>
    conversationOf(ctx.db, (req.params as { id: string }).id),
  );

  app.post('/api/work-items/:id/messages', async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = MessageBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'body must be { text, messageId? }' });
    const [item] = await ctx.db.select({ id: workItems.id }).from(workItems).where(eq(workItems.id, id));
    if (!item) return reply.code(404).send({ error: 'not found' });
    try {
      return { result: await replyFromConsole(ctx, id, body.data) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  // Docs/decisions/0060: Ask the factory, the project's conversation that names no work item.
  app.get('/api/projects/:id/conversation', async (req) =>
    projectConversation(ctx.db, (req.params as { id: string }).id),
  );

  app.post('/api/projects/:id/messages', async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = MessageBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'body must be { text, messageId? }' });
    const [project] = await ctx.db.select({ id: projects.id }).from(projects).where(eq(projects.id, id));
    if (!project) return reply.code(404).send({ error: 'project not found' });
    try {
      return reply.code(202).send({ result: await askFromConsole(ctx, id, body.data) });
    } catch (err) {
      return fail(reply, err);
    }
  });
}
