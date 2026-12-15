/**
 * The component schemas of the spec the SDK was generated from (the `schemas`
 * section of camunda-schema-bundler's `spec-metadata.json`), with helpers to
 * resolve them.
 *
 * ```ts
 * import { getComponentSchema, getSchemaFields } from '@camunda8/orchestration-cluster-api/spec-schemas';
 *
 * const body = getComponentSchema('ProcessInstanceCreationInstruction'); // JSON Schema
 * getSchemaFields('ProcessInstanceSearchQuery').properties; // filter, sort, page
 * ```
 *
 * Separate from `./spec-metadata` so that code needing only operation metadata
 * does not load the schemas (and vice versa). `./spec-metadata` re-exports these
 * functions.
 *
 * @module
 */
import { specSchemas as schemas } from './gen/specMetadataSchemas.gen';
import type { SpecJsonSchema } from './specMetadataTypes';

export type { SpecJsonSchema } from './specMetadataTypes';
/** The component schemas of the spec, by name (`{ readonly [name: string]: SpecJsonSchema }`). */
export { schemas };

const REF_PREFIX = '#/components/schemas/';

/**
 * A component schema by name (e.g. an operation's `requestBodySchemaRef` or
 * `successResponseSchemaRef`), or by `$ref` (`#/components/schemas/<Name>`).
 * Returns `undefined` for an unknown name.
 */
export function getComponentSchema(nameOrRef: string): SpecJsonSchema | undefined {
  const name = nameOrRef.startsWith(REF_PREFIX) ? nameOrRef.slice(REF_PREFIX.length) : nameOrRef;
  return Object.hasOwn(schemas, name) ? schemas[name] : undefined;
}

/**
 * Follows `$ref`s from `schema` until it reaches a schema that is not a bare
 * `$ref` (cycle-safe). Returns `undefined` when a `$ref` does not resolve.
 */
export function resolveSchemaRef(schema: SpecJsonSchema): SpecJsonSchema | undefined {
  const seen = new Set<string>();
  let current: SpecJsonSchema | undefined = schema;
  while (current && typeof current.$ref === 'string') {
    if (seen.has(current.$ref)) return undefined;
    seen.add(current.$ref);
    current = getComponentSchema(current.$ref);
  }
  return current;
}

/**
 * The top-level fields of an object schema: its own `properties` merged with those
 * inherited through `allOf` (own properties win), `$ref`s resolved. `required` lists
 * the names required by the schema or any `allOf` member. `oneOf`/`anyOf` variants
 * are not merged: walk them yourself.
 */
export function getSchemaFields(schema: SpecJsonSchema | string): {
  readonly properties: { readonly [name: string]: SpecJsonSchema };
  readonly required: readonly string[];
} {
  const properties: Record<string, SpecJsonSchema> = {};
  const required = new Set<string>();
  const visiting = new Set<SpecJsonSchema>();
  const visit = (s: SpecJsonSchema | undefined): void => {
    const r = s && resolveSchemaRef(s);
    if (!r || visiting.has(r)) return;
    visiting.add(r);
    for (const member of r.allOf ?? []) visit(member);
    Object.assign(properties, r.properties ?? {});
    for (const n of r.required ?? []) required.add(n);
    // Active-path set: a schema repeated in a later allOf branch is not a cycle.
    visiting.delete(r);
  };
  visit(typeof schema === 'string' ? getComponentSchema(schema) : schema);
  return { properties, required: [...required] };
}
