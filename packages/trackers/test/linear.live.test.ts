// Linear introspection (section 7.1, "verify in M0"). Writes the schema used to check field names.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const live = process.env.FACTORY_LIVE_TESTS === '1';
const key = process.env.LINEAR_API_KEY;

async function gql(query: string): Promise<Record<string, unknown>> {
  const res = await fetch('https://api.linear.app/graphql', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: key! },
    body: JSON.stringify({ query }),
  });
  const body = (await res.json()) as { data?: Record<string, unknown>; errors?: unknown };
  if (!res.ok || body.errors) throw new Error(JSON.stringify(body.errors ?? res.status));
  return body.data!;
}

describe.skipIf(!live || !key)(
  'linear live contract (skipped: needs FACTORY_LIVE_TESTS=1 and LINEAR_API_KEY)',
  () => {
    it('reads the viewer and commits the introspected type names', async () => {
      const viewer = (await gql('query { viewer { id name } }')).viewer as { id: string };
      expect(viewer.id).toBeTruthy();
      const schema = await gql('query { __schema { types { name kind fields { name } } } }');
      writeFileSync(join(__dirname, '../src/linear/introspection.json'), JSON.stringify(schema, null, 1));
      const names = (schema.__schema as { types: Array<{ name: string }> }).types.map((t) => t.name);
      for (const t of ['Issue', 'IssueLabel', 'WorkflowState', 'Team', 'Cycle', 'IssueRelation', 'Webhook'])
        expect(names).toContain(t);
    });
  },
);
