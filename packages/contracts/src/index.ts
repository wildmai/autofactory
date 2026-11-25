import type { WorkReport } from './generated/types';

export * from './generated/types';
export { SCHEMA_NAMES, type SchemaName } from './names';
export { pathGlobs } from './paths';
export { getSchema, schemas, type JsonSchema } from './schemas';
export { reviewOutputErrors } from './review';
export { dereference, harnessSchema, strictModeViolations } from './strict';
export { formatErrors, validate, validateAgainst, type ValidationResult } from './validate';

/** A problem one agent found in work outside its own paths, or a reviewer finding (docs/decisions/0028). */
export type Finding = WorkReport['findings'][number];
