// Docs/decisions/0072: every published role as an agent file in the operator's Claude config (~/.claude/agents).
import { and, eq, roleVersions, roles } from '@factory/db';
import { type ResolvedRole, syncAgentFiles } from '@factory/harness';
import { FactoryConfigSchema, loadSkills, resolveRole, tierModel } from '@factory/registry';
import type { AppContext } from './context';

/**
 * The files carry the role as the factory's defaults resolve it (the built-in tier models, no project's own model):
 * roles are shared by every project. Each run passes its project's resolved copy of the same definition with
 * --agents, which takes precedence over the file of the same name.
 */
export async function syncClaudeAgents(
  ctx: Pick<AppContext, 'db' | 'registry' | 'logger' | 'claudeAgentsDir'>,
): Promise<void> {
  const dir = ctx.claudeAgentsDir;
  if (!dir) return;
  try {
    const rows = await ctx.db
      .select({
        roleId: roleVersions.roleId,
        version: roleVersions.version,
        spec: roleVersions.spec,
        prompt: roleVersions.prompt,
      })
      .from(roles)
      .innerJoin(
        roleVersions,
        and(eq(roleVersions.roleId, roles.id), eq(roleVersions.version, roles.currentVersion)),
      )
      .where(and(eq(roles.archived, false), eq(roleVersions.published, true)));
    const defaults = FactoryConfigSchema.shape.harnesses.parse(undefined);
    const skills = loadSkills(ctx.registry.configDir);
    const resolved: ResolvedRole[] = [];
    for (const row of rows) {
      try {
        resolved.push(
          resolveRole(row, {
            skills,
            mcp: ctx.registry.mcp,
            defaultModel: tierModel({ harnesses: defaults }),
          }),
        );
      } catch (err) {
        ctx.logger.warn({ err: String(err), role: row.roleId }, 'agent file not written');
      }
    }
    const r = syncAgentFiles(
      dir,
      resolved.filter((x) => x.harness === 'claude_code'),
    );
    if (r.written.length || r.removed.length || r.skipped.length)
      ctx.logger.info({ dir, ...r }, 'agent files synced');
  } catch (err) {
    ctx.logger.warn({ err: String(err), dir }, 'agent files not synced');
  }
}
