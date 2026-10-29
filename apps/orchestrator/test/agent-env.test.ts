import { parseFactoryConfig } from '@factory/registry';
import { afterEach, describe, expect, it } from 'vitest';
import type { AppContext } from '../src/context';
import { agentEnv } from '../src/jobs/work';

const ctx = (env: Record<string, string>) => ({ env }) as unknown as AppContext;
const config = (env_passthrough: string[]) =>
  parseFactoryConfig({ project: { slug: 'demo', name: 'Demo' }, harnesses: { env_passthrough } });

describe('agentEnv', () => {
  afterEach(() => {
    for (const k of ['NPM_TOKEN', 'FACTORY_GITHUB_TOKEN']) Reflect.deleteProperty(process.env, k);
  });

  it('adds the host variables the project lists to the harness credentials (0035)', () => {
    process.env.NPM_TOKEN = 'npm';
    process.env.FACTORY_GITHUB_TOKEN = 'tracker';
    expect(agentEnv(ctx({ ANTHROPIC_API_KEY: 'a' }), config(['NPM_TOKEN', 'UNSET_NAME']))).toEqual({
      NPM_TOKEN: 'npm',
      ANTHROPIC_API_KEY: 'a',
    });
    expect(agentEnv(ctx({}), config([]))).toEqual({});
  });
});
