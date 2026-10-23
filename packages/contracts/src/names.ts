export const SCHEMA_NAMES = ['plan', 'work_report', 'review', 'decision', 'triage'] as const;
export type SchemaName = (typeof SCHEMA_NAMES)[number];
