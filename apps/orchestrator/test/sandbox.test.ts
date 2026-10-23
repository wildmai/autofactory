// Decision 0010: local worktrees by default, Docker when the project asks for it.
import { parseFactoryConfig } from '@factory/registry';
import { describe, expect, it } from 'vitest';
import { sandboxFor } from '../src/context';
import { sandboxCheck } from '../src/sandbox';

const env = { FACTORY_RUNNER_IMAGE: 'factory-runner:local', FACTORY_CONTAINER_RUNTIME: 'docker' };
const config = (sandbox?: object) =>
  parseFactoryConfig({ project: { slug: 's', name: 'S' }, ...(sandbox ? { sandbox } : {}) });

describe('sandbox', () => {
  it('defaults to local worktrees: no container for any role', () => {
    expect(config().sandbox).toEqual({ mode: 'local', image: null, network: 'bridge', proxy: null });
    expect(sandboxFor(env, config(), { workspace: 'worktree' })).toBeUndefined();
  });

  it('wraps every worker run in docker mode, and a container role even in local mode', () => {
    expect(
      sandboxFor(env, config({ mode: 'docker', network: 'factory-egress', proxy: 'http://egress:3128' }), {
        workspace: 'worktree',
      }),
    ).toEqual({
      image: 'factory-runner:local',
      network: 'factory-egress',
      proxy: 'http://egress:3128',
      runtime: 'docker',
    });
    expect(sandboxFor(env, config({ image: 'my/runner:1' }), { workspace: 'container' })).toMatchObject({
      image: 'my/runner:1',
    });
  });

  it('verifies the runtime and names the fix when it is missing', async () => {
    expect(await sandboxCheck(env, config())).toMatchObject({ ok: true });
    const missing = await sandboxCheck(
      { ...env, FACTORY_CONTAINER_RUNTIME: 'no-such-runtime' },
      config({ mode: 'docker' }),
    );
    expect(missing).toMatchObject({ ok: false, detail: 'no-such-runtime is not available' });
    expect(missing.fix).toMatch(/set the sandbox to Local/);
  });
});
