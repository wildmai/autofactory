// Creating projects and binding trackers (section 7.2), shared by the API routes, the CLI's project import and the
// console's setup wizard (docs/decisions/0016).
import { createHash, randomBytes } from 'node:crypto';
import { events, and, appendEvent, bindings, desc, eq, newId, projects } from '@factory/db';
import { type FactoryConfig, parseFactoryConfig } from '@factory/registry';
import type { Provider } from '@factory/trackers';
import type { AppContext, BindingRow, ProjectRow } from './context';
import { syncSchedules, validateSchedules } from './schedules';

/** A request the caller got wrong; routes answer with `status`. */
export class SetupError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

export function publicBinding(b: BindingRow) {
  const { secretId: _s, webhookSecretId: _w, ...rest } = b;
  return rest;
}

function parseConfig(ctx: AppContext, input: unknown): FactoryConfig {
  try {
    const config = parseFactoryConfig(input);
    validateSchedules(config, ctx.registry.playbooks);
    return config;
  } catch (err) {
    throw new SetupError((err as Error).message);
  }
}

export async function createProject(ctx: AppContext, input: unknown): Promise<ProjectRow> {
  const config = parseConfig(ctx, input);
  const id = newId();
  const inserted = await ctx.db
    .insert(projects)
    .values({ id, slug: config.project.slug, name: config.project.name, config })
    .onConflictDoNothing()
    .returning();
  if (!inserted.length) throw new SetupError(`project ${config.project.slug} exists`, 409);
  await syncSchedules(ctx.db, id, config);
  await appendEvent(ctx.db, { projectId: id, type: 'project.created', data: { slug: config.project.slug } });
  return inserted[0]!;
}

export async function updateProjectSettings(
  ctx: AppContext,
  id: string,
  input: unknown,
): Promise<ProjectRow> {
  const config = parseConfig(ctx, input);
  const [p] = await ctx.db
    .update(projects)
    .set({ config, name: config.project.name, updatedAt: new Date() })
    .where(eq(projects.id, id))
    .returning();
  if (!p) throw new SetupError('not found', 404);
  await syncSchedules(ctx.db, id, config);
  await appendEvent(ctx.db, { projectId: id, type: 'project.settings', data: {} });
  return p;
}

export type GithubBindingInput = {
  token: string;
  owner?: string;
  repo?: string;
  project_number?: number | null;
};
export type LinearBindingInput = { token: string; team_key?: string };

/** Stores the token encrypted, upserts the binding as pending and queues verification. */
export async function bindGithub(
  ctx: AppContext,
  project: ProjectRow,
  input: GithubBindingInput,
): Promise<BindingRow> {
  const cfg = parseFactoryConfig(project.config);
  const owner = input.owner ?? cfg.bindings.github?.owner;
  const repo = input.repo ?? cfg.bindings.github?.repo;
  if (!owner || !repo)
    throw new SetupError('owner and repo are required (in the body or the project config)');
  const secretId = await ctx.secrets.put(`binding:${project.id}:github:token`, input.token);
  const webhookSecretId = await ctx.secrets.put(
    `binding:${project.id}:github:webhook`,
    randomBytes(24).toString('hex'),
  );
  const externalRef = {
    owner,
    repo,
    projectNumber: input.project_number ?? cfg.bindings.github?.project_number ?? null,
  };
  const [b] = await ctx.db
    .insert(bindings)
    .values({
      id: newId(),
      projectId: project.id,
      provider: 'github',
      externalRef,
      secretId,
      webhookSecretId,
      isStatusSource: cfg.bindings.status_source === 'github',
    })
    .onConflictDoUpdate({
      target: [bindings.projectId, bindings.provider],
      set: { externalRef, secretId, webhookSecretId, status: 'pending' },
    })
    .returning();
  await ctx.queue.send('verify', { bindingId: b!.id }, { singletonKey: `verify:${b!.id}` });
  return b!;
}

export async function bindLinear(
  ctx: AppContext,
  project: ProjectRow,
  input: LinearBindingInput,
): Promise<BindingRow> {
  const cfg = parseFactoryConfig(project.config);
  const teamKey = input.team_key ?? cfg.bindings.linear?.team_key;
  if (!teamKey) throw new SetupError('team_key is required (in the body or the project config)');
  const secretId = await ctx.secrets.put(`binding:${project.id}:linear:token`, input.token);
  const webhookSecretId = await ctx.secrets.put(
    `binding:${project.id}:linear:webhook`,
    randomBytes(24).toString('hex'),
  );
  const externalRef = { teamKey, teamId: null };
  const [b] = await ctx.db
    .insert(bindings)
    .values({
      id: newId(),
      projectId: project.id,
      provider: 'linear',
      externalRef,
      secretId,
      webhookSecretId,
      isStatusSource: cfg.bindings.status_source === 'linear' || !cfg.bindings.github,
    })
    .onConflictDoUpdate({
      target: [bindings.projectId, bindings.provider],
      set: { externalRef, secretId, webhookSecretId, status: 'pending' },
    })
    .returning();
  await ctx.queue.send('verify', { bindingId: b!.id }, { singletonKey: `verify:${b!.id}` });
  return b!;
}

export type ImportResult = {
  project: ProjectRow;
  action: 'created' | 'updated' | 'unchanged';
  bound: Provider[];
};

/**
 * `factory start --config`: creates the project from a settings file, or updates it when the file changed since
 * the last import; binds each tracker the file names when a token is given and the project has no binding yet.
 */
export async function importProject(
  ctx: AppContext,
  opts: { text: string; source: string; tokens?: Partial<Record<Provider, string>> },
): Promise<ImportResult> {
  const config = parseConfig(ctx, opts.text);
  const hash = createHash('sha256').update(opts.text).digest('hex');
  let [project] = await ctx.db.select().from(projects).where(eq(projects.slug, config.project.slug));
  let action: ImportResult['action'] = 'unchanged';
  if (!project) {
    project = await createProject(ctx, config);
    action = 'created';
  } else {
    const [last] = await ctx.db
      .select({ data: events.data })
      .from(events)
      .where(and(eq(events.projectId, project.id), eq(events.type, 'project.imported')))
      .orderBy(desc(events.id))
      .limit(1);
    if ((last?.data as { hash?: string } | undefined)?.hash !== hash) {
      project = await updateProjectSettings(ctx, project.id, config);
      action = 'updated';
    }
  }
  if (action !== 'unchanged')
    await appendEvent(ctx.db, {
      projectId: project.id,
      type: 'project.imported',
      data: { hash, source: opts.source, action },
    });
  const existing = await ctx.db.select().from(bindings).where(eq(bindings.projectId, project.id));
  const bound: Provider[] = [];
  for (const provider of ['github', 'linear'] as const) {
    const token = opts.tokens?.[provider];
    if (!token || !config.bindings[provider] || existing.some((b) => b.provider === provider)) continue;
    if (provider === 'github') await bindGithub(ctx, project, { token });
    else await bindLinear(ctx, project, { token });
    bound.push(provider);
  }
  if (action !== 'unchanged' || bound.length) ctx.notify();
  return { project, action, bound };
}
