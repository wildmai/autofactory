// Decision 0010: the Docker sandbox is optional; when a project uses it, verification checks the runtime and image.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { FactoryConfig } from '@factory/registry';
import type { CheckResult } from '@factory/trackers';
import type { Env } from './env';

const run = promisify(execFile);

export async function sandboxCheck(
  env: Pick<Env, 'FACTORY_RUNNER_IMAGE' | 'FACTORY_CONTAINER_RUNTIME'>,
  config: FactoryConfig,
): Promise<CheckResult> {
  if (config.sandbox.mode === 'local')
    return {
      check: 'Sandbox',
      ok: true,
      detail: 'local git worktrees with your claude/codex login',
      fix: null,
    };
  const runtime = env.FACTORY_CONTAINER_RUNTIME;
  const image = config.sandbox.image ?? env.FACTORY_RUNNER_IMAGE;
  try {
    await run(runtime, ['version', '--format', '{{.Server.Version}}'], { timeout: 15_000 });
  } catch {
    return {
      check: 'Sandbox',
      ok: false,
      detail: `${runtime} is not available`,
      fix: `Install and start ${runtime}, or set the sandbox to Local in Settings`,
    };
  }
  try {
    await run(runtime, ['image', 'inspect', image], { timeout: 15_000 });
  } catch {
    return {
      check: 'Sandbox',
      ok: false,
      detail: `runner image ${image} not found`,
      fix: 'Build it with `pnpm runner:build`, or name an existing image in Settings',
    };
  }
  return {
    check: 'Sandbox',
    ok: true,
    detail: `docker image ${image}, network ${config.sandbox.network}`,
    fix: null,
  };
}
