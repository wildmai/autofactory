// Serves the built console (apps/console/dist) from the orchestrator, so one process and port is enough in
// production; `pnpm dev` uses Vite on :7310 instead. Unknown paths fall back to index.html (client routes).
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

export const DEFAULT_CONSOLE_DIR = resolve(import.meta.dirname, '../../../console/dist');

export function serveConsole(app: FastifyInstance, dir: string | undefined): void {
  const root = resolve(dir ?? DEFAULT_CONSOLE_DIR);
  if (!existsSync(join(root, 'index.html'))) return;
  app.get('/*', async (req, reply) => {
    const path = decodeURIComponent((req.params as { '*': string })['*'] ?? '');
    if (path.startsWith('api/') || path.startsWith('webhooks/'))
      return reply.code(404).send({ error: 'not found' });
    const file = normalize(join(root, path));
    const target =
      file.startsWith(root) && existsSync(file) && statSync(file).isFile() ? file : join(root, 'index.html');
    const ext = extname(target);
    reply.header('content-type', TYPES[ext] ?? 'application/octet-stream');
    reply.header(
      'cache-control',
      target.includes(`${join(root, 'assets')}`) ? 'public, max-age=31536000, immutable' : 'no-cache',
    );
    return reply.send(readFileSync(target));
  });
}
