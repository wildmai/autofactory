import decision from '../schemas/decision.schema.json' with { type: 'json' };
import interaction from '../schemas/interaction.schema.json' with { type: 'json' };
import itemDecision from '../schemas/item_decision.schema.json' with { type: 'json' };
import plan from '../schemas/plan.schema.json' with { type: 'json' };
import preferenceReview from '../schemas/preference_review.schema.json' with { type: 'json' };
import preferences from '../schemas/preferences.schema.json' with { type: 'json' };
import review from '../schemas/review.schema.json' with { type: 'json' };
import triage from '../schemas/triage.schema.json' with { type: 'json' };
import workReport from '../schemas/work_report.schema.json' with { type: 'json' };
import type { SchemaName } from './names';

export type JsonSchema = Record<string, unknown>;

export const schemas: Record<SchemaName, JsonSchema> = {
  plan,
  work_report: workReport,
  review,
  decision,
  triage,
  preferences,
  interaction,
  preference_review: preferenceReview,
  item_decision: itemDecision,
};

/** Returns a deep copy so callers can never mutate the shared schema objects. */
export function getSchema(name: SchemaName): JsonSchema {
  return structuredClone(schemas[name]);
}
