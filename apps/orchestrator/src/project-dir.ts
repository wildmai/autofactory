// Docs/decisions/0057: everything the factory writes for a project goes in <home>/projects/<slug>/.
import { join } from 'node:path';
import { projectDir } from '@factory/harness';
import type { AppContext } from './context';

/** A path inside the project's folder: projectPath(ctx, project, 'runs', id, 'checks'). */
export function projectPath(
  ctx: Pick<AppContext, 'env'>,
  project: { slug: string },
  ...parts: string[]
): string {
  return join(projectDir(ctx.env.FACTORY_HOME, project.slug), ...parts);
}
