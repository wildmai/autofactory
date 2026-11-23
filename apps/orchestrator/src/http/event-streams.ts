import type { FastifyInstance, FastifyReply } from 'fastify';

/** Long-lived console streams must disconnect before Fastify waits for open HTTP connections. */
export function eventStreams(app: FastifyInstance): (reply: FastifyReply) => boolean {
  const active = new Set<FastifyReply['raw']>();
  let closing = false;
  app.addHook('preClose', async () => {
    closing = true;
    await Promise.all(
      [...active].map(
        (stream) =>
          new Promise<void>((resolve) => {
            stream.once('close', resolve);
            stream.destroy();
          }),
      ),
    );
  });

  return (reply) => {
    if (closing) {
      reply.code(503).send({ error: 'server is shutting down' });
      return false;
    }
    const stream = reply.hijack().raw;
    if (stream.destroyed) return false;
    active.add(stream);
    stream.once('close', () => active.delete(stream));
    stream.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    stream.write(': connected\n\n');
    return true;
  };
}
