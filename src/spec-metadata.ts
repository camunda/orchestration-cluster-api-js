/**
 * The spec metadata the SDK was generated from: camunda-schema-bundler's
 * `spec-metadata.json`, passed through verbatim and versioned with the package,
 * so consumers never need a second copy of the spec that can drift from the SDK.
 *
 * ```ts
 * import {
 *   getOperationMetadata,
 *   specMetadata,
 * } from '@camunda8/orchestration-cluster-api/spec-metadata';
 *
 * specMetadata.specHash; // 'sha256:…'
 * const op = getOperationMetadata('createProcessInstance');
 * op.summary; // 'Create process instance'
 * op.vendorExtensions?.['x-added-in-version']; // '8.6'
 * const body = getComponentSchema(op.requestBodySchemaRef!); // JSON Schema
 * op.parameters[0]?.description; // parameter docs
 * ```
 *
 * Operations are keyed by their spec `operationId` (note: `CamundaClient` methods,
 * and the `./operations` map, spell `XML` as `Xml`). This subpath is separate from
 * `./operations` so that importing the routing map alone does not load it.
 *
 * @module
 */
import { type SpecOperationId, specMetadata } from './gen/specMetadata.gen';
import type { SpecJsonSchema, SpecOperationMetadata } from './specMetadataTypes';

export type {
  SpecJsonSchema,
  SpecMetadata,
  SpecOperationCli,
  SpecOperationMetadata,
  SpecOperationParameter,
  SpecOperationQueryParam,
} from './specMetadataTypes';
export type { SpecOperationId };
export { specMetadata };

let byId: Map<string, SpecOperationMetadata<SpecOperationId>> | undefined;

function index(): Map<string, SpecOperationMetadata<SpecOperationId>> {
  byId ??= new Map(specMetadata.operations.map((op) => [op.operationId, op]));
  return byId;
}

/** True when `id` is the `operationId` of an operation in the spec metadata. */
export function hasOperationMetadata(id: string): id is SpecOperationId {
  return index().has(id);
}

/**
 * The spec metadata of one operation, by its spec `operationId`. Throws for an
 * unknown ID (check untrusted input with {@link hasOperationMetadata} first).
 */
export function getOperationMetadata<Id extends SpecOperationId>(
  id: Id
): SpecOperationMetadata<SpecOperationId> & { readonly operationId: Id } {
  const op = index().get(id);
  if (!op) throw new Error(`Unknown operation: ${String(id)}`);
  return op as SpecOperationMetadata<SpecOperationId> & { readonly operationId: Id };
}

const REF_PREFIX = '#/components/schemas/';

/**
 * A component schema by name (e.g. an operation's `requestBodySchemaRef` or
 * `successResponseSchemaRef`), or by `$ref` (`#/components/schemas/<Name>`).
 * Returns `undefined` for an unknown name.
 */
export function getComponentSchema(nameOrRef: string): SpecJsonSchema | undefined {
  const name = nameOrRef.startsWith(REF_PREFIX) ? nameOrRef.slice(REF_PREFIX.length) : nameOrRef;
  return Object.hasOwn(specMetadata.schemas, name) ? specMetadata.schemas[name] : undefined;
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
