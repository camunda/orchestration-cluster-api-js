// Tenant scope of a worker's job activation (issue #180).
//
// Every worker entry point (JobWorker, ThreadedJobWorker, the Effect worker) resolves the
// tenants it activates against with the same precedence:
//
//   1. explicit `tenantIds` on the worker config →
//   2. `CAMUNDA_TENANT_IDS` (comma-split into `config.tenantIds`; trimmed, blanks dropped here) →
//   3. `[CAMUNDA_DEFAULT_TENANT_ID]` →
//   4. omitted (the server uses the authenticated principal's authorized tenants).
//
// `tenantFilter` is passed through as given. With `tenantFilter: 'ASSIGNED'` the server
// ignores `tenantIds`, so none are sent.

import type { TenantFilterEnum, TenantId } from '../gen/types.gen';

/** Tenant options accepted by every worker config. */
export interface WorkerTenantOptions {
  /** Tenants to activate jobs for. Empty or omitted falls back to the client configuration. */
  readonly tenantIds?: readonly (TenantId | string)[];
  /** Tenant filtering strategy (`PROVIDED` | `ASSIGNED`). Omitted: server default (`PROVIDED`). */
  readonly tenantFilter?: TenantFilterEnum;
}

/** The subset of the client configuration the resolution reads. */
export interface WorkerTenantClientConfig {
  readonly tenantIds?: readonly string[];
  readonly defaultTenantId?: string | null;
}

/** The tenant fields to spread into an `activateJobs` body. */
export interface WorkerTenantScope {
  tenantIds?: TenantId[];
  tenantFilter?: TenantFilterEnum;
}

function nonEmpty(list: readonly string[] | undefined): TenantId[] | undefined {
  if (!list) return undefined;
  const cleaned = list.map((t) => String(t).trim()).filter((t) => t !== '');
  return cleaned.length > 0 ? (cleaned as TenantId[]) : undefined;
}

/** Resolve the activation tenant scope of a worker (see the precedence above). */
export function resolveWorkerTenantScope(
  opts: WorkerTenantOptions,
  config: WorkerTenantClientConfig | undefined
): WorkerTenantScope {
  const tenantFilter = opts.tenantFilter;
  if (tenantFilter === 'ASSIGNED') return { tenantFilter };
  const def = config?.defaultTenantId;
  const tenantIds =
    nonEmpty(opts.tenantIds) ??
    nonEmpty(config?.tenantIds) ??
    (def != null && String(def).trim() !== '' ? [def as TenantId] : undefined);
  return {
    ...(tenantIds ? { tenantIds } : {}),
    ...(tenantFilter ? { tenantFilter } : {}),
  };
}

/**
 * Whether a pushed job's `tenantId` lies outside an explicit (`PROVIDED`) tenant set. A job
 * the server dispatched before a re-subscription changed the scope can still arrive afterwards;
 * it must not run. Unknown scope (ASSIGNED, no tenant list) or a job without a tenant: false.
 */
export function outsideTenantScope(scope: WorkerTenantScope, tenantId: unknown): boolean {
  if (scope.tenantFilter === 'ASSIGNED' || !scope.tenantIds || scope.tenantIds.length === 0)
    return false;
  if (typeof tenantId !== 'string') return false;
  return !scope.tenantIds.includes(tenantId as TenantId);
}

/** A stable key of a tenant scope, to detect a change. */
export function tenantScopeKey(scope: WorkerTenantScope): string {
  return JSON.stringify([scope.tenantFilter ?? null, scope.tenantIds ?? []]);
}
