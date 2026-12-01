import type { JsonSchema } from './schemas';

const FORBIDDEN_KEYWORDS = ['minItems', 'maxItems', 'pattern', 'format', 'minLength', 'maxLength'];

/**
 * Lists violations of the strict-mode rules Codex `--output-schema` needs (section 12):
 * every property required, additionalProperties false, no minItems/pattern/format.
 */
export function strictModeViolations(schema: unknown, path = '#'): string[] {
  const out: string[] = [];
  if (!schema || typeof schema !== 'object') return out;
  const node = schema as JsonSchema;
  for (const kw of FORBIDDEN_KEYWORDS) if (kw in node) out.push(`${path}: keyword ${kw} is not allowed`);
  const props = node.properties as Record<string, unknown> | undefined;
  if (props) {
    if (node.additionalProperties !== false) out.push(`${path}: additionalProperties must be false`);
    const required = new Set((node.required as string[] | undefined) ?? []);
    for (const key of Object.keys(props)) {
      if (!required.has(key)) out.push(`${path}/properties/${key}: must be listed in required`);
      out.push(...strictModeViolations(props[key], `${path}/properties/${key}`));
    }
  }
  if (node.items) out.push(...strictModeViolations(node.items, `${path}/items`));
  const defs = node.$defs as Record<string, unknown> | undefined;
  if (defs)
    for (const [k, v] of Object.entries(defs)) out.push(...strictModeViolations(v, `${path}/$defs/${k}`));
  return out;
}

/** Inlines local `#/$defs/...` references, for harnesses that reject $ref (verify in M0). */
export function dereference(schema: JsonSchema): JsonSchema {
  const defs = (schema.$defs ?? {}) as Record<string, unknown>;
  const walk = (node: unknown, depth: number): unknown => {
    if (depth > 32) throw new Error('dereference: reference cycle');
    if (Array.isArray(node)) return node.map((n) => walk(n, depth));
    if (!node || typeof node !== 'object') return node;
    const obj = node as JsonSchema;
    if (typeof obj.$ref === 'string' && obj.$ref.startsWith('#/$defs/')) {
      const target = defs[obj.$ref.slice('#/$defs/'.length)];
      if (target === undefined) throw new Error(`dereference: unknown ${obj.$ref}`);
      return walk(target, depth + 1);
    }
    const copy: JsonSchema = {};
    for (const [k, v] of Object.entries(obj)) if (k !== '$defs') copy[k] = walk(v, depth);
    return copy;
  };
  return walk(schema, 0) as JsonSchema;
}

/**
 * The schema as handed to a harness CLI: Claude Code 2.1.x rejects the draft 2020-12 `$schema`
 * meta-URI (docs/decisions/0001), so it is removed. Nullable fields omitted by historical reports are explicit
 * required fields on the wire. Validation in code still uses the backward-compatible schema.
 */
export function harnessSchema(schema: JsonSchema): JsonSchema {
  const wire = structuredClone(schema);
  const requireProperties = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const child of node) requireProperties(child);
      return;
    }
    const object = node as JsonSchema;
    Reflect.deleteProperty(object, '$schema');
    if (object.properties) object.required = Object.keys(object.properties as JsonSchema);
    for (const child of Object.values(object)) requireProperties(child);
  };
  requireProperties(wire);
  return wire;
}
