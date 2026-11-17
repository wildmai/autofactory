// Docs/decisions/0037: tool calls a role was refused wait in the console until a person allows the rule that would
// have let them through (a new published role version) or dismisses them. The next run of the role has the rule.
import { type Db, and, appendEvent, desc, eq, roleVersions, roles, sql } from '@factory/db';
import { type SettingsRule, ruleCovers, ruleTool } from '@factory/harness';
import {
  type RoleSpec,
  createDraft,
  currentRoleVersion,
  parseRoleSpec,
  publishVersion,
} from '@factory/registry';

export type ToolRequest = {
  role: string;
  roleName: string;
  rule: string;
  tool: string;
  /** The latest refused call's input: a command, a path or a URL. */
  detail: string;
  count: number;
  lastAt: string;
  itemKey: string | null;
  taskKey: string | null;
  /** Deny rules of the role's current version that allowing the rule removes. */
  blockedBy: string[];
  /**
   * Docs/decisions/0038: the role already allows the rule, so the refusal came from outside the factory's rules and
   * Allow would change nothing.
   */
  allowedByRole: boolean;
  /** Deny and ask rules in Claude Code's own settings files on this host that match the refused call. */
  elsewhere: SettingsRule[];
};

/** Settings rules about the same calls as `rule`. Read rules also govern Glob and Grep. */
function related(settings: SettingsRule[], rule: string): SettingsRule[] {
  const tool = ruleTool(rule);
  return settings.filter((s) => {
    if (ruleCovers(s.rule, rule) || ruleCovers(rule, s.rule)) return true;
    return (tool === 'Glob' || tool === 'Grep') && ruleTool(s.rule) === 'Read';
  });
}

/** How far back refusals are offered: older ones belong to runs nobody is waiting on. */
const WINDOW_DAYS = 14;

/**
 * Refusals in this project's runs that came after the last decision on their role and rule, with the deny and ask
 * rules of Claude Code's settings files (`claudeSettingsRules`) that match each.
 */
export async function pendingToolRequests(
  db: Db,
  projectId: string,
  settings: SettingsRule[] = [],
): Promise<ToolRequest[]> {
  const res = await db.execute<{
    role: string;
    rule: string;
    tool: string;
    detail: string;
    count: number;
    last_at: string;
    item_key: string | null;
    task_key: string | null;
  }>(sql`
    with refused as (
      select r.role_id as role, x->>'rule' as rule, x->>'tool' as tool, coalesce(x->>'detail', '') as detail,
        e.created_at, w.external_key, t.key as task_key
      from events e
      join runs r on r.id = e.run_id
      left join work_items w on w.id = e.work_item_id
      left join tasks t on t.id = e.task_id
      cross join lateral jsonb_array_elements(coalesce(e.data->'refusals', '[]'::jsonb)) x
      where e.project_id = ${projectId} and e.type = 'run.finished'
        and e.created_at > now() - make_interval(days => ${WINDOW_DAYS})
    ),
    decided as (
      select data->>'role' as role, data->>'rule' as rule, max(created_at) as at
      from events where type in ('role.tool_allowed', 'role.tool_dismissed') group by 1, 2
    )
    select f.role, f.rule, count(*)::int as count, max(f.created_at) as last_at,
      (array_agg(f.tool order by f.created_at desc))[1] as tool,
      (array_agg(f.detail order by f.created_at desc))[1] as detail,
      (array_agg(f.external_key order by f.created_at desc))[1] as item_key,
      (array_agg(f.task_key order by f.created_at desc))[1] as task_key
    from refused f
    left join decided d on d.role = f.role and d.rule = f.rule
    where f.rule is not null and (d.at is null or f.created_at > d.at)
    group by f.role, f.rule
    order by max(f.created_at) desc
    limit 50`);
  const specs = new Map<string, RoleSpec | null>();
  const out: ToolRequest[] = [];
  for (const r of res.rows) {
    if (!specs.has(r.role)) {
      const row = await currentRoleVersion(db, r.role);
      specs.set(r.role, row ? parseRoleSpec(row.spec) : null);
    }
    const spec = specs.get(r.role);
    if (!spec) continue;
    out.push({
      role: r.role,
      roleName: spec.name,
      rule: r.rule,
      tool: r.tool,
      detail: r.detail,
      count: r.count,
      lastAt: new Date(r.last_at).toISOString(),
      itemKey: r.item_key,
      taskKey: r.task_key,
      blockedBy: spec.tools.deny.filter((d) => ruleCovers(d, r.rule)),
      allowedByRole: !withRule(spec.tools, r.rule).changed,
      elsewhere: related(settings, r.rule),
    });
  }
  return out;
}

/** The role's tools with `rule` allowed: added unless an allow rule covers it, and every deny covering it removed. */
export function withRule(
  tools: RoleSpec['tools'],
  rule: string,
): { tools: RoleSpec['tools']; removedDeny: string[]; changed: boolean } {
  const removedDeny = tools.deny.filter((d) => ruleCovers(d, rule));
  const add = !tools.allow.some((a) => ruleCovers(a, rule));
  return {
    tools: {
      ...tools,
      allow: add ? [...tools.allow, rule] : tools.allow,
      deny: tools.deny.filter((d) => !removedDeny.includes(d)),
    },
    removedDeny,
    changed: add || removedDeny.length > 0,
  };
}

/**
 * Publishes a new version of the role with `rule` allowed. An open draft stays the newest version, with the same
 * change, so the person editing it keeps their work.
 */
export async function allowTool(
  db: Db,
  a: { projectId: string; roleId: string; rule: string },
): Promise<{ version: number | null; removedDeny: string[] }> {
  return db.transaction(async (tx) => {
    await tx.select({ id: roles.id }).from(roles).where(eq(roles.id, a.roleId)).for('update');
    const current = await currentRoleVersion(tx, a.roleId);
    if (!current) throw new Error(`role ${a.roleId} has no published version`);
    const spec = parseRoleSpec(current.spec);
    const next = withRule(spec.tools, a.rule);
    let version: number | null = null;
    if (next.changed) {
      const [latest] = await tx
        .select()
        .from(roleVersions)
        .where(eq(roleVersions.roleId, a.roleId))
        .orderBy(desc(roleVersions.version))
        .limit(1);
      const draft = latest && !latest.published ? latest : null;
      if (draft)
        await tx
          .delete(roleVersions)
          .where(and(eq(roleVersions.roleId, a.roleId), eq(roleVersions.version, draft.version)));
      const row = await createDraft(tx, a.roleId, {
        spec: { ...spec, tools: next.tools },
        prompt: current.prompt,
        note: `Allowed ${a.rule} from the console`,
        createdBy: 'console',
      });
      await publishVersion(tx, a.roleId, row.version);
      version = row.version;
      if (draft) {
        const draftSpec = parseRoleSpec(draft.spec);
        await createDraft(tx, a.roleId, {
          spec: { ...draftSpec, tools: withRule(draftSpec.tools, a.rule).tools },
          prompt: draft.prompt,
          note: draft.note,
          createdBy: draft.createdBy,
        });
      }
    }
    await appendEvent(tx, {
      projectId: a.projectId,
      type: 'role.tool_allowed',
      data: { role: a.roleId, rule: a.rule, version, removed_deny: next.removedDeny },
    });
    return { version, removedDeny: next.removedDeny };
  });
}

/** Hides the role's refusals of `rule` until it is refused again. */
export async function dismissTool(
  db: Db,
  a: { projectId: string; roleId: string; rule: string },
): Promise<void> {
  await appendEvent(db, {
    projectId: a.projectId,
    type: 'role.tool_dismissed',
    data: { role: a.roleId, rule: a.rule },
  });
}
