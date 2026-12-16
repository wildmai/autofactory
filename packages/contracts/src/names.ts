export const SCHEMA_NAMES = [
  'plan',
  'work_report',
  'review',
  'decision',
  'triage',
  'preferences',
  'interaction',
  'preference_review',
  'item_decision',
] as const;
export type SchemaName = (typeof SCHEMA_NAMES)[number];
