// `pnpm pack:npm` (docs/decisions/0016): bundles apps/cli with every @factory/* workspace package into one file,
// keeps third-party packages external at the versions installed here, copies the seed config, migrations and
// built console next to it, and runs `npm pack`. Prints the tarball path; nothing is published.
import { execSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { type Plugin, build } from 'esbuild';

const ROOT = join(import.meta.dirname, '..');
const OUT = join(ROOT, 'dist', 'npm');
const STAGE = join(OUT, 'autofactory');

export const PACKAGE_NAME = 'autofactory';

type Pkg = {
  version?: string;
  description?: string;
  optionalDependencies?: Record<string, string>;
};
const readJson = <T>(file: string): T => JSON.parse(readFileSync(file, 'utf8')) as T;

/** `drizzle-orm/node-postgres` → `drizzle-orm`; `@scope/name/sub` → `@scope/name`. */
export function packageName(specifier: string): string {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!;
}

/** The installed version a file sees: the nearest node_modules/<name>/package.json walking up from it. */
function installedVersion(name: string, fromFile: string): string {
  let dir = dirname(fromFile);
  for (;;) {
    const candidate = join(dir, 'node_modules', name, 'package.json');
    if (existsSync(candidate)) return readJson<Pkg>(candidate).version!;
    const up = dirname(dir);
    if (up === dir) throw new Error(`${name} is not installed for ${relative(ROOT, fromFile)}`);
    dir = up;
  }
}

/** Marks every bare import outside the workspace as external and records the version each importer sees. */
function externals(found: Map<string, Set<string>>): Plugin {
  return {
    name: 'factory-externals',
    setup(b) {
      b.onResolve({ filter: /^[^./]/ }, (args) => {
        if (args.kind === 'entry-point' || args.path.startsWith('@factory/') || args.path.startsWith('node:'))
          return undefined;
        const name = packageName(args.path);
        const versions = found.get(name) ?? new Set<string>();
        versions.add(installedVersion(name, args.importer));
        found.set(name, versions);
        return { path: args.path, external: true };
      });
    },
  };
}

export async function packNpm(opts: { skipConsoleBuild?: boolean } = {}): Promise<string> {
  const cli = readJson<Pkg>(join(ROOT, 'apps', 'cli', 'package.json'));
  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(join(STAGE, 'dist'), { recursive: true });

  if (!opts.skipConsoleBuild)
    // A NODE_ENV inherited from a test runner would ship React's development build.
    execSync('pnpm --filter @factory/console build', {
      cwd: ROOT,
      stdio: 'inherit',
      env: { ...process.env, NODE_ENV: 'production' },
    });
  if (!existsSync(join(ROOT, 'apps', 'console', 'dist', 'index.html')))
    throw new Error('apps/console/dist is missing; build the console first');

  const found = new Map<string, Set<string>>();
  const result = await build({
    entryPoints: [join(ROOT, 'apps', 'cli', 'src', 'bin.ts')],
    outfile: join(STAGE, 'dist', 'factory.js'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    sourcemap: false,
    legalComments: 'none',
    metafile: true,
    logLevel: 'warning',
    plugins: [externals(found)],
  });
  const bundled = Object.keys(result.metafile.inputs);
  const fakes = bundled.filter((f) => f.includes('tools/fake-'));
  if (fakes.length) throw new Error(`test fakes ended up in the bundle: ${fakes.join(', ')}`);

  const dependencies: Record<string, string> = {};
  for (const [name, versions] of [...found].sort(([a], [b]) => a.localeCompare(b))) {
    if (versions.size > 1)
      throw new Error(`${name} resolves to several versions in the workspace: ${[...versions].join(', ')}`);
    dependencies[name] = [...versions][0]!;
  }

  // Seed content, migrations (with drizzle's meta/_journal.json) and the console without source maps.
  cpSync(join(ROOT, 'config'), join(STAGE, 'assets', 'config'), { recursive: true });
  cpSync(join(ROOT, 'packages', 'db', 'drizzle'), join(STAGE, 'assets', 'drizzle'), { recursive: true });
  cpSync(join(ROOT, 'apps', 'console', 'dist'), join(STAGE, 'assets', 'console'), {
    recursive: true,
    filter: (src) => !src.endsWith('.map'),
  });
  cpSync(join(ROOT, 'apps', 'cli', 'README.md'), join(STAGE, 'README.md'));
  cpSync(join(ROOT, 'LICENSE'), join(STAGE, 'LICENSE'));

  const manifest = {
    name: PACKAGE_NAME,
    version: cli.version,
    description:
      'Software Factory: turns labelled GitHub or Linear issues into reviewed pull requests with Claude Code and Codex.',
    type: 'module',
    bin: { factory: 'dist/factory.js', autofactory: 'dist/factory.js' },
    files: ['dist', 'assets', 'README.md', 'LICENSE'],
    engines: { node: '>=22' },
    license: 'Apache-2.0',
    keywords: ['agents', 'claude-code', 'codex', 'github', 'linear', 'automation'],
    dependencies,
    optionalDependencies: cli.optionalDependencies,
  };
  writeFileSync(join(STAGE, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);

  const tarball = execSync('npm pack --pack-destination ..', { cwd: STAGE, encoding: 'utf8' })
    .trim()
    .split('\n')
    .at(-1)!;
  return join(OUT, tarball);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  packNpm({ skipConsoleBuild: process.argv.includes('--skip-console-build') }).then(
    (tarball) => console.log(tarball),
    (err) => {
      console.error(err);
      process.exit(1);
    },
  );
}
