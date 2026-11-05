// Docs/decisions/0060: one person, every channel. `people` in the project's settings links a person's identities, so
// what they wrote shows under one name wherever they wrote it. Names only: permissions never come from here.
import type { FactoryConfig } from '@factory/registry';

export type Person = FactoryConfig['people'][number];

/** The person a channel's author id belongs to: a GitHub login, a Linear display name, a Feishu open_id. */
export function personFor(
  config: Pick<FactoryConfig, 'people'>,
  channel: string,
  id: string | null | undefined,
): Person | null {
  if (!id) return null;
  const key = channel === 'github' || channel === 'linear' || channel === 'feishu' ? channel : null;
  if (!key) return null;
  const same = (a: string | undefined) =>
    a !== undefined && (key === 'feishu' ? a === id : a.toLowerCase() === id.toLowerCase());
  return config.people.find((p) => same(p[key])) ?? null;
}
