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
 * ```
 *
 * Operations are keyed by their spec `operationId` (note: `CamundaClient` methods,
 * and the `./operations` map, spell `XML` as `Xml`). This subpath is separate from
 * `./operations` so that importing the routing map alone does not load it.
 *
 * @module
 */
import { type SpecOperationId, specMetadata } from './gen/specMetadata.gen';
import type { SpecOperationMetadata } from './specMetadataTypes';

export type {
  SpecMetadata,
  SpecOperationCli,
  SpecOperationMetadata,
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
