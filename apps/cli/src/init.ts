// `factory init`: writes factory.env (secrets, database, port, Jev key) and, optionally, a project folder,
// projects/<slug>/ with its factory.yaml and its GitHub token in project.env (docs/decisions/0016, 0057). Run it
// again with another repository to add a project. Interactive by default; `--yes` takes flags and defaults.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { type Exec, execVersion, pingDatabase, redactUrl } from '@factory/orchestrator/doctor';
import { stringify } from 'yaml';
import { DEFAULT_PORT, ensureEnvFile, projectFolder, readEnvFile, resolveHome, writeEnvValues } from './home';
import { type Printer, bold, dim, printer } from './print';

export type Ask = (question: string, fallback?: string) => Promise<string>;

export type InitOptions = {
  home?: string;
  yes?: boolean;
  repo?: string;
  token?: string;
  label?: string;
  branch?: string;
  testCommand?: string;
  databaseUrl?: string;
  port?: number;
  jevKey?: string;
  ask?: Ask;
  exec?: Exec;
  out?: Printer;
  env?: NodeJS.ProcessEnv;
};

export type InitResult = { home: string; envFile: string; projectFile: string | null };

export function terminalAsk(): Ask & { close(): void } {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const ask = (async (q: string, fallback?: string) => {
    const answer = (await rl.question(`${q}${fallback ? dim(` [${fallback}]`) : ''} `)).trim();
    return answer || fallback || '';
  }) as Ask & { close(): void };
  ask.close = () => rl.close();
  return ask;
}

const yes = (a: string) => /^y(es)?$/i.test(a);
const REPO = /^[\w.-]+\/[\w.-]+$/;

/** The project file `factory start` imports: only what differs from the defaults in section 16. */
export function projectYaml(p: {
  owner: string;
  repo: string;
  label: string;
  branch: string;
  test?: string;
}): string {
  const doc = {
    project: { slug: slugify(p.repo), name: p.repo, default_branch: p.branch },
    bindings: { github: { owner: p.owner, repo: p.repo } },
    triggers: { label: p.label },
    ...(p.test ? { checks: { test: p.test } } : {}),
  };
  return `# Written by \`factory init\`. \`factory start\` applies it again when it changes; every other setting\n# (section 16 of the spec, factory.example.yaml) can be added here or changed in the console. Tokens go in\n# project.env next to this file.\n${stringify(doc)}`;
}

export function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'project'
  );
}

export async function runInit(o: InitOptions = {}): Promise<InitResult> {
  const out = o.out ?? printer();
  const exec = o.exec ?? execVersion;
  const interactive = !o.yes && o.ask !== undefined;
  const ask: Ask = o.ask ?? (async (_q, fallback) => fallback ?? '');
  const home = resolveHome(o.home, o.env);
  const { file: envFile, created } = ensureEnvFile(home);
  out.note(created ? `Created ${envFile} with new secrets.` : `Using ${envFile} (secrets kept).`);
  const current = readEnvFile(envFile);
  const values: Record<string, string | null> = {};

  // Database
  let dbUrl = o.databaseUrl ?? null;
  if (!dbUrl && interactive) {
    const current_ = current.FACTORY_DATABASE_URL ? redactUrl(current.FACTORY_DATABASE_URL) : 'built-in';
    dbUrl =
      (await ask(
        `${bold('Database')}: Enter keeps ${current_}; or paste a postgres:// URL (or "built-in"):`,
      )) || null;
  }
  if (dbUrl === 'built-in') values.FACTORY_DATABASE_URL = null;
  else if (dbUrl) {
    const error = await pingDatabase(dbUrl);
    if (error)
      out.warn(`Could not connect to ${redactUrl(dbUrl)}: ${error}. Saved anyway; fix it before starting.`);
    values.FACTORY_DATABASE_URL = dbUrl;
  }

  // Port
  let port = o.port;
  if (port === undefined && interactive)
    port = Number(await ask(`${bold('Console port')}:`, String(DEFAULT_PORT)));
  if (port !== undefined && port !== DEFAULT_PORT) values.FACTORY_BIND = `127.0.0.1:${port}`;

  // Jev
  let jev = o.jevKey;
  if (jev === undefined && interactive && !current.JEV_API_KEY)
    jev = await ask(`${bold('Jev API key')} (optional; without it the supervisor makes the judgments):`);
  if (jev) values.JEV_API_KEY = jev;
  writeEnvValues(envFile, values);

  // First project
  let repo = o.repo;
  if (!repo && interactive)
    repo = await ask(
      `${bold('GitHub repository')} for the factory to work on (owner/repo; Enter to do it in the browser):`,
    );
  let projectFile: string | null = null;
  if (repo) {
    if (!REPO.test(repo)) throw new Error(`"${repo}" is not owner/repo`);
    const [owner, name] = repo.split('/') as [string, string];
    let token = o.token ?? '';
    if (!token) {
      const ghToken = (await exec('gh', ['auth', 'token']))?.trim();
      const login = ghToken ? (await exec('gh', ['api', 'user', '--jq', '.login']))?.trim() : null;
      if (
        ghToken &&
        (!interactive || yes(await ask(`Use your GitHub CLI login${login ? ` (${login})` : ''}? [Y/n]`, 'y')))
      )
        token = ghToken;
      else if (interactive)
        token = await ask(
          'GitHub token (fine-grained: Issues, Pull requests, Contents read/write on this repository):',
        );
    }
    const label = o.label ?? (interactive ? await ask(`${bold('Trigger label')}:`, 'factory') : 'factory');
    const branch = o.branch ?? (interactive ? await ask(`${bold('Default branch')}:`, 'main') : 'main');
    const test =
      o.testCommand ??
      (interactive ? await ask(`${bold('Test command')} run on every change (optional):`) : '');
    const folder = projectFolder(home, slugify(name));
    projectFile = folder.configFile;
    if (existsSync(projectFile) && interactive && !yes(await ask(`Replace ${projectFile}? [y/N]`, 'n')))
      projectFile = null;
    else {
      mkdirSync(folder.dir, { recursive: true, mode: 0o700 });
      writeFileSync(projectFile, projectYaml({ owner, repo: name, label, branch, test: test || undefined }));
      out.note(`Wrote ${projectFile}.`);
    }
    if (token) writeEnvValues(folder.envFile, { FACTORY_GITHUB_TOKEN: token });
    else out.warn('No GitHub token: connect it in the console (Settings) after starting.');
  }
  return { home, envFile, projectFile };
}
