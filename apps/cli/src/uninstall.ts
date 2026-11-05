// `factory uninstall`: removes what the factory put on this machine (docs/decisions/0041). The order matters: the
// service first, or it restarts the factory and recreates the home folder; Postgres before its data.
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { redactUrl } from '@factory/orchestrator/doctor';
import { DEFAULT_PORT, ENV_FILE, databaseUrlFrom } from './home';
import type { Ask } from './init';
import { stopEmbeddedPostgres } from './postgres';
import type { Printer } from './print';
import { type Run, SERVICE_NAME, runService, unitHome, unitPath } from './service';
import { splitBind } from './start';

export type UninstallOptions = {
  home: string;
  settings: Record<string, string>;
  yes?: boolean;
  keepData?: boolean;
  port?: number;
  databaseUrl?: string;
  /** Absent when there is no terminal to answer on: deleting the data then needs --yes. */
  ask?: Ask;
  /** Installed from npm, so the package itself is left to remove. */
  packaged?: boolean;
  out: Printer;
  run?: Run;
  unitFile?: string;
};

/** Deleting recursively on a mistyped --home or FACTORY_HOME must not be possible; every real home has factory.env. */
export function assertRemovableHome(home: string): void {
  const toUserHome = relative(home, homedir());
  if (!isAbsolute(toUserHome) && toUserHome.split(sep)[0] !== '..')
    throw new Error(`Refusing to delete ${home}: it holds your home folder.`);
  if (!existsSync(join(home, ENV_FILE)))
    throw new Error(`Refusing to delete ${home}: it has no ${ENV_FILE}, so it is not a factory home.`);
}

export async function factoryAnswers(base: string): Promise<boolean> {
  return fetch(`${base}/health`, { signal: AbortSignal.timeout(3000) })
    .then((r) => r.ok)
    .catch(() => false);
}

export async function runUninstall(o: UninstallOptions): Promise<number> {
  const { home, out } = o;
  const unitFile = o.unitFile ?? unitPath();
  const hasUnit = existsSync(unitFile);
  const serviceHome = hasUnit ? unitHome(readFileSync(unitFile, 'utf8')) : null;
  const ownService = serviceHome === home;
  const hasHome = existsSync(home);
  const deleting = hasHome && !o.keepData;
  if (deleting) assertRemovableHome(home);

  if (!hasHome && !ownService) out.note(`Nothing to remove: no ${home} and no service for it.`);
  if (hasUnit && !ownService)
    out.warn(`Leaving ${SERVICE_NAME}: it runs ${serviceHome ?? 'an unknown home'}, not ${home}.`);

  const externalDb = databaseUrlFrom(o.settings, o.databaseUrl);
  if (deleting) {
    out.warn('This permanently deletes:');
    if (ownService) out.warn(`  ${SERVICE_NAME}`);
    out.warn(
      `  ${home}: settings and secrets, the built-in database, workspaces with any unpushed work, logs`,
    );
    if (externalDb)
      out.warn(
        `It does not touch ${redactUrl(externalDb)}, but the tokens stored there cannot be read without FACTORY_SECRET_KEY in ${ENV_FILE}. Back the key up or use --keep-data.`,
      );
    if (!o.yes) {
      if (!o.ask)
        throw new Error('Deleting needs confirmation: pass --yes, or --keep-data to keep the data.');
      if (!/^y(es)?$/i.test(await o.ask('Delete all of this? [y/N]'))) {
        out.note('Nothing changed.');
        return 0;
      }
    }
  }

  if (ownService) runService('uninstall', { home, out, run: o.run, unitFile });

  if (hasHome) {
    const bind = splitBind(o.settings.FACTORY_BIND);
    const host = bind?.host ?? '127.0.0.1';
    const base = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${o.port ?? bind?.port ?? DEFAULT_PORT}`;
    if (await factoryAnswers(base))
      throw new Error(`A factory is running at ${base}. Stop it (Ctrl+C), then run this again.`);
    await stopEmbeddedPostgres(join(home, 'postgres'));
  }

  if (deleting) {
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 3 });
    } catch (err) {
      throw new Error(`Could not delete all of ${home}, remove the rest by hand: ${(err as Error).message}`);
    }
    out.note(`Deleted ${home}.`);
    if (o.settings.FACTORY_PUBLIC_URL)
      out.note('Webhooks the factory added on GitHub or Linear stay; remove them in those settings.');
  } else if (hasHome) {
    out.note(`Kept ${home}. Delete it yourself, or run \`factory\` to use it again.`);
  }
  if (o.packaged) out.note('Last step, to remove the command: npm uninstall -g autofactory');
  return 0;
}
