// Where the seed config, migrations and built console live: next to the bundle in the npm package
// (assets/), or in the repository when the CLI runs from source.
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export type Assets = {
  packaged: boolean;
  version: string;
  configDir: string;
  migrationsDir: string;
  consoleDir: string;
};

export function findAssets(here: string = import.meta.dirname): Assets {
  const pkgRoot = resolve(here, '..');
  if (existsSync(join(pkgRoot, 'assets', 'config'))) {
    return {
      packaged: true,
      version: readVersion(join(pkgRoot, 'package.json')),
      configDir: join(pkgRoot, 'assets', 'config'),
      migrationsDir: join(pkgRoot, 'assets', 'drizzle'),
      consoleDir: join(pkgRoot, 'assets', 'console'),
    };
  }
  const repo = resolve(here, '../../..');
  return {
    packaged: false,
    version: readVersion(join(pkgRoot, 'package.json')),
    configDir: join(repo, 'config'),
    migrationsDir: join(repo, 'packages', 'db', 'drizzle'),
    consoleDir: join(repo, 'apps', 'console', 'dist'),
  };
}

function readVersion(file: string): string {
  try {
    return (JSON.parse(readFileSync(file, 'utf8')) as { version?: string }).version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}
