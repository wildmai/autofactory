import Ajv2020, { type ErrorObject, type ValidateFunction } from 'ajv/dist/2020.js';
import type { SchemaName } from './names';
import { schemas } from './schemas';

const ajv = new Ajv2020({ allErrors: true, strict: true, allowUnionTypes: true });
const compiled = new Map<string, ValidateFunction>();

function validatorFor(schema: object): ValidateFunction {
  const key = JSON.stringify(schema);
  let fn = compiled.get(key);
  if (!fn) {
    fn = ajv.compile(schema);
    compiled.set(key, fn);
  }
  return fn;
}

export type ValidationResult<T> =
  | { ok: true; value: T; errors: [] }
  | { ok: false; value: null; errors: string[] };

export function formatErrors(errors: ErrorObject[] | null | undefined): string[] {
  return (errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message ?? 'is invalid'}`.trim());
}

/** Validates against any JSON Schema (used for Jev fallback schemas built at runtime). */
export function validateAgainst<T>(schema: object, data: unknown): ValidationResult<T> {
  const fn = validatorFor(schema);
  if (fn(data)) return { ok: true, value: data as T, errors: [] };
  return { ok: false, value: null, errors: formatErrors(fn.errors) };
}

export function validate<T>(name: SchemaName, data: unknown): ValidationResult<T> {
  return validateAgainst<T>(schemas[name], data);
}
