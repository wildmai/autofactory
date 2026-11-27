import { isDeepStrictEqual } from 'node:util';
import { type DbOrTx, and, desc, eq, roleVersions, roles } from '@factory/db';
import type { HarnessKind, ResolvedRole } from '@factory/harness';
import { resolveAgentMcp, resolveAgentSkills } from './agent-resources';
import type { Effort, ModelTier } from './config';
import { type McpLibrary, type RoleSpec, type SkillLibrary, loadRoles, parseRoleSpec } from './roles';

export type RoleVersionRow = typeof roleVersions.$inferSelect;

/**
 * Seeds roles from config/ on every boot: one published v1 per role directory not yet in the database, and a new
 * published version of a role nobody has edited when config/ changed it (docs/decisions/0035). A role with any
 * version not written by the seed is left alone.
 */
export async function seedRoles(db: DbOrTx, configDir: string, actor = 'seed'): Promise<string[]> {
  const seeded: string[] = [];
  for (const { spec, prompt } of loadRoles(configDir)) {
    const [existing] = await db.select().from(roles).where(eq(roles.id, spec.id));
    if (existing) {
      const versions = await listRoleVersions(db, spec.id);
      const latest = versions[0];
      if (
        !latest ||
        existing.archived ||
        versions.some((v) => v.createdBy !== actor) ||
        latest.version !== existing.currentVersion ||
        (isDeepStrictEqual(parseRoleSpec(latest.spec), spec) && latest.prompt === prompt)
      )
        continue;
      await db.insert(roleVersions).values({
        roleId: spec.id,
        version: latest.version + 1,
        spec,
        prompt,
        note: 'Updated from config/',
        createdBy: actor,
        published: true,
      });
      await db
        .update(roles)
        .set({ currentVersion: latest.version + 1 })
        .where(eq(roles.id, spec.id));
      seeded.push(spec.id);
      continue;
    }
    await db.insert(roleVersions).values({
      roleId: spec.id,
      version: 1,
      spec,
      prompt,
      note: 'Seeded from config/',
      createdBy: actor,
      published: true,
    });
    await db.insert(roles).values({ id: spec.id, currentVersion: 1 });
    seeded.push(spec.id);
  }
  return seeded;
}

export async function currentRoleVersion(db: DbOrTx, roleId: string): Promise<RoleVersionRow | null> {
  const [role] = await db
    .select()
    .from(roles)
    .where(and(eq(roles.id, roleId), eq(roles.archived, false)));
  if (!role) return null;
  const [row] = await db
    .select()
    .from(roleVersions)
    .where(and(eq(roleVersions.roleId, roleId), eq(roleVersions.version, role.currentVersion)));
  return row ?? null;
}

export async function getRoleVersion(
  db: DbOrTx,
  roleId: string,
  version: number,
): Promise<RoleVersionRow | null> {
  const [row] = await db
    .select()
    .from(roleVersions)
    .where(and(eq(roleVersions.roleId, roleId), eq(roleVersions.version, version)));
  return row ?? null;
}

export async function listRoleVersions(db: DbOrTx, roleId: string): Promise<RoleVersionRow[]> {
  return db
    .select()
    .from(roleVersions)
    .where(eq(roleVersions.roleId, roleId))
    .orderBy(desc(roleVersions.version));
}

/** Console edits create a draft version (section 9, versioning rules). */
export async function createDraft(
  db: DbOrTx,
  roleId: string,
  input: { spec: unknown; prompt: string; note: string; createdBy: string },
): Promise<RoleVersionRow> {
  const spec = parseRoleSpec(input.spec);
  if (spec.id !== roleId) throw new Error(`spec.id ${spec.id} does not match role ${roleId}`);
  const [latest] = await db
    .select({ v: roleVersions.version })
    .from(roleVersions)
    .where(eq(roleVersions.roleId, roleId))
    .orderBy(desc(roleVersions.version))
    .limit(1);
  const version = (latest?.v ?? 0) + 1;
  const [row] = await db
    .insert(roleVersions)
    .values({
      roleId,
      version,
      spec,
      prompt: input.prompt,
      note: input.note,
      createdBy: input.createdBy,
      published: false,
    })
    .returning();
  if (!latest) await db.insert(roles).values({ id: roleId, currentVersion: version });
  return row!;
}

/** Publish makes a version current; only published versions run. */
export async function publishVersion(db: DbOrTx, roleId: string, version: number): Promise<void> {
  const row = await getRoleVersion(db, roleId, version);
  if (!row) throw new Error(`role ${roleId} has no version ${version}`);
  await db
    .update(roleVersions)
    .set({ published: true })
    .where(and(eq(roleVersions.roleId, roleId), eq(roleVersions.version, version)));
  await db.update(roles).set({ currentVersion: version }).where(eq(roles.id, roleId));
}

export type ResolveOptions = (
  | { skills: SkillLibrary; mcp: McpLibrary }
  | { configDir: string; repoDir?: string }
) & {
  /** Override the role's harness (a plan may name one per task). */
  harness?: HarnessKind | null;
  /** The model for a role that names none: factory.yaml's harness model, else its tier's (tierModel, 0071). */
  defaultModel?: (h: HarnessKind, tier: ModelTier) => string | null;
  /**
   * Docs/decisions/0071: a run's own tier and effort (a supervisor triage is lighter than its plan). The role's model,
   * when it names one, still wins over the tier.
   */
  profile?: { tier?: ModelTier; effort?: Effort | null };
};

/** Turns a stored role version into what the harness adapter needs for one run. */
export function resolveRole(
  row: Pick<RoleVersionRow, 'roleId' | 'version' | 'spec' | 'prompt'>,
  opts: ResolveOptions,
): ResolvedRole {
  const spec = parseRoleSpec(row.spec) as RoleSpec;
  const harness = opts.harness ?? spec.harness;
  const skills =
    'configDir' in opts
      ? resolveAgentSkills(opts.configDir, spec.harness, spec.skills, opts.repoDir)
      : opts.skills;
  const mcp = 'configDir' in opts ? resolveAgentMcp(opts.configDir, spec.mcp_servers) : opts.mcp;
  const missingSkills = spec.skills.filter((s) => !skills.has(s));
  if (missingSkills.length)
    throw new Error(`role ${spec.id} names unknown skills: ${missingSkills.join(', ')}`);
  const missingMcp = spec.mcp_servers.filter((s) => !mcp.has(s));
  if (missingMcp.length)
    throw new Error(`role ${spec.id} names unknown MCP servers: ${missingMcp.join(', ')}`);
  return {
    id: spec.id,
    version: row.version,
    name: spec.name,
    group: spec.group,
    harness,
    model: spec.model ?? opts.defaultModel?.(harness, opts.profile?.tier ?? spec.tier) ?? null,
    effort: opts.profile?.effort !== undefined ? opts.profile.effort : spec.effort,
    prompt: row.prompt,
    workspace: spec.workspace,
    permissions: spec.permissions,
    tools: spec.tools,
    skills: spec.skills.map((s) => {
      const { name, sha256, files } = skills.get(s)!;
      return { name, sha256, files };
    }),
    mcpServers: spec.mcp_servers.map((m) => {
      const { name, command, args, env } = mcp.get(m)!;
      return { name, command, args, env };
    }),
    budget: spec.budget,
    outputSchema: spec.output_schema,
  };
}
