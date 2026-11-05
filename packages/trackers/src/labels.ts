import type { LabelSpec } from './types';

export const FACTORY_PREFIX = 'factory:';
export const WORK_KINDS = [
  'idea',
  'feature',
  'bug',
  'refactor',
  'docs',
  'ops',
  'question',
  'out_of_scope',
  'scheduled',
  'internal',
] as const;
export const ROLE_IDS = [
  'supervisor',
  'analyst',
  'architect',
  'backend',
  'frontend',
  'tester',
  'reviewer',
  'deployer',
] as const;

/** Every label the factory may set; created up front by the Labels verification check. */
export function factoryLabels(trigger = 'factory', maxCycles = 5): LabelSpec[] {
  const blue = '2F55D4';
  const grey = '6B7280';
  return [
    { name: trigger, color: blue, description: 'Hand this issue to the software factory' },
    { name: 'factory:task', color: grey, description: 'A task in a factory plan' },
    { name: 'factory:blocked', color: 'C2410C', description: 'The factory needs a person' },
    { name: 'factory:scheduled', color: grey, description: 'Opened by a factory schedule' },
    { name: 'factory:internal', color: grey, description: 'Factory internal work' },
    {
      name: 'factory:proposed',
      color: grey,
      description: 'Proposed by the factory; add the trigger label to start it',
    },
    ...WORK_KINDS.map((k) => ({ name: `factory:kind/${k}`, color: grey, description: `Work kind: ${k}` })),
    ...ROLE_IDS.map((r) => ({ name: `factory:role/${r}`, color: grey, description: `Role: ${r}` })),
    ...['claude_code', 'codex'].map((h) => ({
      name: `factory:harness/${h}`,
      color: grey,
      description: `Harness: ${h}`,
    })),
    ...Array.from({ length: maxCycles }, (_, i) => ({
      name: `factory:cycle/${i + 1}`,
      color: grey,
      description: `PDCA cycle ${i + 1}`,
    })),
  ];
}

export const isFactoryLabel = (name: string): boolean => name.startsWith(FACTORY_PREFIX);

/** Replaces the factory-owned labels, keeping every label a person set. */
export function mergeLabels(current: string[], factoryOwned: string[]): string[] {
  return [...current.filter((l) => !isFactoryLabel(l)), ...factoryOwned.filter(isFactoryLabel)];
}
