// Section 10.1/10.4: POST {base}/v1/systemone, GET {base}/v1/models. The only HTTP model call in the factory.
import { type Answer, normalizeAnswer } from './answers';
import type { Question } from './catalog';

export type JevRequest = { model: string; state: unknown; questions: Record<string, Question> };
export type JevResponse = {
  answers: Record<string, Answer>;
  model: string | null;
  inputTokens: number | null;
  latencyMs: number;
};

export class JevError extends Error {
  constructor(
    message: string,
    readonly kind: 'validation' | 'http' | 'network' | 'timeout',
    readonly status: number | null = null,
    readonly detail: unknown = null,
  ) {
    super(message);
  }
}

export type JevClientOptions = {
  baseUrl: string;
  apiKey: string;
  timeoutMs?: number;
  retries?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
};

const RETRYABLE = (s: number) => s === 429 || s >= 500;

export class JevClient {
  private readonly base: string;
  constructor(private readonly opts: JevClientOptions) {
    this.base = opts.baseUrl.replace(/\/$/, '');
  }

  private async call(path: string, init: RequestInit): Promise<unknown> {
    const fetchImpl = this.opts.fetchImpl ?? fetch;
    const sleep = this.opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
    const retries = this.opts.retries ?? 2;
    let lastErr: JevError | null = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (attempt > 0) await sleep(Math.min(8000, 500 * 2 ** (attempt - 1)));
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.opts.timeoutMs ?? 10_000);
      try {
        const res = await fetchImpl(`${this.base}${path}`, {
          ...init,
          headers: {
            authorization: `Bearer ${this.opts.apiKey}`,
            'content-type': 'application/json',
            ...(init.headers ?? {}),
          },
          signal: controller.signal,
        });
        const text = await res.text();
        const body = text ? (JSON.parse(text) as unknown) : null;
        if (res.ok) return body;
        if (res.status === 422)
          throw new JevError(
            `Jev rejected the request: ${JSON.stringify((body as { detail?: unknown })?.detail ?? body).slice(0, 500)}`,
            'validation',
            422,
            (body as { detail?: unknown })?.detail ?? body,
          );
        lastErr = new JevError(`Jev HTTP ${res.status}`, 'http', res.status, body);
        if (!RETRYABLE(res.status)) throw lastErr;
        const retryAfter = Number(res.headers.get('retry-after'));
        if (retryAfter > 0 && attempt < retries) await sleep(Math.min(retryAfter * 1000, 30_000));
      } catch (err) {
        if (
          err instanceof JevError &&
          (err.kind === 'validation' || (err.kind === 'http' && !RETRYABLE(err.status ?? 0)))
        )
          throw err;
        if (!(err instanceof JevError)) {
          const aborted = (err as Error).name === 'AbortError';
          lastErr = new JevError(
            aborted ? 'Jev timed out' : `Jev unreachable: ${(err as Error).message}`,
            aborted ? 'timeout' : 'network',
          );
        }
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastErr ?? new JevError('Jev failed', 'network');
  }

  /** Model names from GET /v1/models. The live API answers `{ models: [{ name }] }` and lists only aliases. */
  async models(): Promise<string[]> {
    type Entry = string | { id?: string; name?: string };
    const body = (await this.call('/v1/models', { method: 'GET' })) as
      | { data?: Entry[]; models?: Entry[] }
      | Entry[];
    const list = Array.isArray(body) ? body : (body.data ?? body.models ?? []);
    return list.map((m) => (typeof m === 'string' ? m : (m.name ?? m.id ?? ''))).filter(Boolean);
  }

  /**
   * Section 10.1 boot check. Pinned versions are served but not listed (docs/decisions/0008), so a model that is
   * not listed is probed with one question and counts as present only if the answer names that exact model.
   */
  async hasModel(model: string): Promise<boolean> {
    if ((await this.models()).includes(model)) return true;
    try {
      const r = await this.judge({
        model,
        state: { probe: 'model check' },
        questions: { probe: { type: 'noul', instructions: 'Always answer.' } },
      });
      return r.model === model;
    } catch (err) {
      if (err instanceof JevError && (err.kind === 'validation' || err.status === 400)) return false;
      throw err;
    }
  }

  async judge(req: JevRequest): Promise<JevResponse> {
    const started = Date.now();
    const body = (await this.call('/v1/systemone', { method: 'POST', body: JSON.stringify(req) })) as Record<
      string,
      unknown
    >;
    const raw = (body.answers ??
      Object.fromEntries(Object.entries(body).filter(([k]) => k !== 'model' && k !== 'usage'))) as Record<
      string,
      Record<string, unknown>
    >;
    const answers: Record<string, Answer> = {};
    for (const [name, q] of Object.entries(req.questions)) {
      if (!raw[name]) throw new JevError(`Jev answer is missing question ${name}`, 'validation');
      answers[name] = normalizeAnswer(q, raw[name]!);
    }
    return {
      answers,
      model: typeof body.model === 'string' ? body.model : null,
      inputTokens: (body.usage as { input_tokens?: number } | undefined)?.input_tokens ?? null,
      latencyMs: Date.now() - started,
    };
  }
}
