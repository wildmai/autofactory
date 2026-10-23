// Section 18: local stand-in for Jev. Serves GET /v1/models and POST /v1/systemone, answering from a table of
// rules keyed by checkpoint (state.checkpoint), state hash or a state substring, with a default per question type.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { type Server, createServer } from 'node:http';
import { parse as parseYaml } from 'yaml';

export type FakeJevRule = {
  checkpoint?: string;
  state_hash?: string;
  state_includes?: string;
  /** How many requests the rule answers before it is used up (default unlimited). */
  times?: number;
  /** Respond with this HTTP status instead (to test retries and fallback). */
  status?: number;
  answers?: Record<string, unknown>;
};
export type FakeJevTable = { model?: string; rules: FakeJevRule[] };
export type FakeJevRequest = {
  checkpoint: string | null;
  state: unknown;
  questions: Record<string, { type: string; criteria?: unknown }>;
};

type Q = { type: 'noul' | 'choice' | 'score'; criteria?: Record<string, string> | string[] };

export function defaultAnswer(q: Q): Record<string, unknown> {
  if (q.type === 'noul') return { noul: 0.9 };
  if (q.type === 'choice') {
    const opts = Object.keys((q.criteria ?? {}) as Record<string, string>);
    const rest = opts.length > 1 ? 0.1 / (opts.length - 1) : 0;
    return {
      choice: opts[0],
      probabilities: Object.fromEntries(opts.map((o, i) => [o, i === 0 ? 0.9 : rest])),
      confidence: 0.8,
    };
  }
  const n = ((q.criteria ?? []) as string[]).length;
  return {
    score: n - 1,
    legend: q.criteria,
    probabilities: Array.from({ length: n }, (_, i) => (i === n - 1 ? 0.9 : 0.1 / Math.max(1, n - 1))),
    confidence: 0.8,
  };
}

/** Builds a choice answer with probability p on `choice`, the rest spread evenly. */
export function choice(options: string[], pick: string, p: number): Record<string, unknown> {
  const rest = options.length > 1 ? (1 - p) / (options.length - 1) : 0;
  return {
    choice: pick,
    probabilities: Object.fromEntries(options.map((o) => [o, o === pick ? p : rest])),
    confidence: p,
  };
}

const stableJson = (v: unknown): string =>
  Array.isArray(v)
    ? `[${v.map(stableJson).join(',')}]`
    : v && typeof v === 'object'
      ? `{${Object.keys(v as object)
          .sort()
          .map((k) => `${JSON.stringify(k)}:${stableJson((v as Record<string, unknown>)[k])}`)
          .join(',')}}`
      : JSON.stringify(v ?? null);

export type FakeJev = {
  url: string;
  requests: FakeJevRequest[];
  table: FakeJevTable;
  close(): Promise<void>;
};

export async function startFakeJev(table: FakeJevTable = { rules: [] }, port = 0): Promise<FakeJev> {
  const requests: FakeJevRequest[] = [];
  const used = new Map<FakeJevRule, number>();
  const model = () => table.model ?? 'jev-1.13.0';
  const server: Server = createServer((req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (!req.headers.authorization?.startsWith('Bearer '))
      return send(401, { detail: 'missing bearer token' });
    if (req.method === 'GET' && req.url === '/v1/models')
      return send(200, { models: [{ name: model(), description: 'fake' }] });
    if (req.method !== 'POST' || req.url !== '/v1/systemone') return send(404, { detail: 'not found' });
    let raw = '';
    req.on('data', (c) => {
      raw += c;
    });
    req.on('end', () => {
      let body: { model?: string; state?: unknown; questions?: Record<string, Q> };
      try {
        body = JSON.parse(raw);
      } catch {
        return send(422, { detail: [{ msg: 'invalid json' }] });
      }
      if (!body.questions || typeof body.questions !== 'object')
        return send(422, { detail: [{ loc: ['questions'], msg: 'field required' }] });
      const stateText = stableJson(body.state);
      const checkpoint = (body.state as { checkpoint?: string } | null)?.checkpoint ?? null;
      requests.push({ checkpoint, state: body.state, questions: body.questions });
      const hash = createHash('sha256').update(stateText).digest('hex');
      const rule = table.rules.find(
        (r) =>
          (r.checkpoint === undefined || r.checkpoint === checkpoint) &&
          (r.state_hash === undefined || r.state_hash === hash) &&
          (r.state_includes === undefined || stateText.includes(r.state_includes)) &&
          (r.times === undefined || (used.get(r) ?? 0) < r.times),
      );
      if (rule) used.set(rule, (used.get(rule) ?? 0) + 1);
      if (rule?.status) return send(rule.status, { detail: 'scripted error' });
      const answers: Record<string, unknown> = {};
      for (const [name, q] of Object.entries(body.questions))
        answers[name] = (rule?.answers?.[name] as object | undefined) ?? defaultAnswer(q);
      send(200, {
        model: body.model ?? model(),
        answers,
        usage: { input_tokens: Math.ceil(raw.length / 4) },
      });
    });
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  const addr = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}`,
    requests,
    table,
    // Drop keep-alive sockets too, so a closed fake really is down for the next request.
    close: () =>
      new Promise((r) => {
        server.close(() => r());
        server.closeAllConnections();
      }),
  };
}

export function loadTable(path: string): FakeJevTable {
  return parseYaml(readFileSync(path, 'utf8')) as FakeJevTable;
}
