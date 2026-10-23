// Jev contract (section 10.1, "verify in M0"): the pinned model exists and a noul question answers.
import { describe, expect, it } from 'vitest';

const live = process.env.FACTORY_LIVE_TESTS === '1';
const key = process.env.JEV_API_KEY;
const base = process.env.JEV_BASE_URL ?? 'https://api.typesafe.ai';
const model = process.env.JEV_MODEL ?? 'jev-1.13.0';

describe.skipIf(!live || !key)(
  'jev live contract (skipped: needs FACTORY_LIVE_TESTS=1 and JEV_API_KEY)',
  () => {
    const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };

    it('lists the pinned model', async () => {
      const res = await fetch(`${base}/v1/models`, { headers });
      expect(res.status).toBe(200);
      expect(JSON.stringify(await res.json())).toContain(model);
    });

    it('answers one noul question with a probability', async () => {
      const res = await fetch(`${base}/v1/systemone`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model,
          state: { text: 'The sky is blue on a clear day.' },
          questions: { true_fact: { type: 'noul', instructions: 'The statement in state is true.' } },
        }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { answers?: Record<string, { noul: number }> } & Record<
        string,
        unknown
      >;
      const answers = (body.answers ?? body) as Record<string, { noul?: number }>;
      expect(answers.true_fact?.noul).toBeGreaterThan(0.5);
    });
  },
);
