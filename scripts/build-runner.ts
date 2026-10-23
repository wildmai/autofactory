// Builds the Docker sandbox image (decision 0010) with the claude/codex versions installed on this host, so the
// container runs exactly what the local sandbox does. Usage: pnpm runner:build [--tag factory-runner:local]
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { parseVersion } from '@factory/harness';

const tagAt = process.argv.indexOf('--tag');
const tag =
  tagAt > 0 ? process.argv[tagAt + 1]! : (process.env.FACTORY_RUNNER_IMAGE ?? 'factory-runner:local');
const runtime = process.env.FACTORY_CONTAINER_RUNTIME ?? 'docker';

function installed(bin: string): string | null {
  try {
    return parseVersion(execFileSync(bin, ['--version'], { encoding: 'utf8' }));
  } catch {
    return null;
  }
}

const claude = installed('claude');
const codex = installed('codex');
if (!claude && !codex) {
  console.error(
    'Neither claude nor codex is installed here; install at least one before building the runner.',
  );
  process.exit(1);
}
console.log(`Building ${tag} with Claude Code ${claude ?? '(none)'} and Codex ${codex ?? '(none)'}`);
try {
  execFileSync(runtime, ['version'], { stdio: 'ignore' });
} catch {
  console.error(
    `${runtime} is not installed or not running. The local sandbox (the default) needs no image.`,
  );
  process.exit(1);
}
execFileSync(
  runtime,
  [
    'build',
    '--build-arg',
    `CLAUDE_CODE_VERSION=${claude ?? ''}`,
    '--build-arg',
    `CODEX_VERSION=${codex ?? ''}`,
    '-t',
    tag,
    join(import.meta.dirname, '..', 'docker', 'factory-runner'),
  ],
  { stdio: 'inherit' },
);
