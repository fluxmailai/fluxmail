/**
 * JSON Schema helpers that telemetry and error messages share, so both read the same argument at
 * the same path. Not exported from `@fluxmail/core/mcp`.
 */

export type JsonSchema = Record<string, unknown>;

export function isSchema(value: unknown): value is JsonSchema {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function alternatives(schema: JsonSchema): JsonSchema[] {
  return ['anyOf', 'oneOf', 'allOf'].flatMap((key) => {
    const list = schema[key];
    return Array.isArray(list) ? list.filter(isSchema) : [];
  });
}

/** The schema and its anyOf/oneOf/allOf branches, flattened a few levels deep. */
export function branches(schema: JsonSchema, depth = 0): JsonSchema[] {
  if (depth > 3) return [schema];
  return [schema, ...alternatives(schema).flatMap((child) => branches(child, depth + 1))];
}

/** Steps of an argument path read at most, so a deep path cannot make a walk run long. */
export const MAX_PATH_STEPS = 8;
