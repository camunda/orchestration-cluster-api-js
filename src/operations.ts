/**
 * HTTP metadata for every SDK operation, generated from the OpenAPI spec.
 *
 * ```ts
 * import { operations, buildOperationPath } from '@camunda8/orchestration-cluster-api/operations';
 *
 * operations.assignRoleToUser.method; // 'PUT'
 * buildOperationPath('assignRoleToUser', { roleId: 'admin', username: 'demo' });
 * // '/roles/admin/users/demo'
 * ```
 *
 * Keys are the `CamundaClient` method names (the spec operationId, except that `XML`
 * is spelled `Xml`, e.g. `getProcessDefinitionXml`); each entry carries the raw
 * spec `operationId` too. Paths are relative to the entry's `server` (the REST base
 * URL, or for `server: 'root'` that base without `/v2`); `buildOperationUrl` resolves
 * a full URL exactly as the client does.
 *
 * @module
 */
import {
  serializeArrayParam,
  serializeObjectParam,
  serializePrimitiveParam,
} from './gen/core/pathSerializer.gen';
import { defaultPathSerializer } from './gen/core/utils.gen';
import { operations } from './gen/operationMetadata.gen';

export { operations };

/** An operation key: the `CamundaClient` method name of the operation. */
export type OperationId = keyof typeof operations;

/** HTTP metadata of one operation. */
export interface OperationMeta {
  /** The operationId in the OpenAPI spec. */
  readonly operationId: string;
  /** Upper-case HTTP method. */
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /**
   * Which server `path` is relative to: `'rest'` is the REST base URL (e.g.
   * `http://host:8080/v2`); `'root'` is that base without its `/v2` suffix (the
   * cluster-admin `/cluster/v2/*` operations). Use {@link buildOperationUrl} to resolve it.
   */
  readonly server: 'rest' | 'root';
  /** Path template relative to `server`, e.g. `/roles/{roleId}/users/{username}`. */
  readonly path: string;
  /** Names of the `{placeholders}` in `path`, in order of appearance. */
  readonly pathParams: readonly string[];
  /**
   * Names of the operation's query parameters (`in: query` in the spec). In the
   * client's flattened method input these are top-level fields alongside the path
   * parameters; every other input field belongs to the request body.
   */
  readonly queryParams: readonly string[];
  /** Content types accepted for the request body; empty when the operation takes no body. */
  readonly requestBodyContentTypes: readonly string[];
  /** HTTP status of a successful response. */
  readonly successStatus: number;
}

// Compile-time guard: every generated entry conforms to OperationMeta.
const _check: Readonly<Record<OperationId, OperationMeta>> = operations;
void _check;

/** The path parameters `buildOperationPath` needs for operation `Op`. */
export type PathParamsOf<Op extends OperationId> = {
  readonly [K in (typeof operations)[Op]['pathParams'][number]]: string | number | bigint;
};

/**
 * Build the request path of an operation by substituting its path parameters, with
 * the same serialiser the client uses (values are URI-encoded). The result is
 * relative to the REST base URL (no `/v2`).
 */
export function buildOperationPath<Op extends OperationId>(
  op: Op,
  params: PathParamsOf<Op>
): string {
  const meta: OperationMeta | undefined = Object.hasOwn(operations, op)
    ? operations[op]
    : undefined;
  if (!meta) throw new Error(`Unknown operation: ${String(op)}`);
  const path: Record<string, unknown> = {};
  for (const name of meta.pathParams) {
    const value = (params as Record<string, unknown>)[name];
    if (value === undefined || value === null) {
      throw new Error(`Missing path parameter '${name}' for operation ${String(op)}`);
    }
    path[name] = typeof value === 'bigint' ? value.toString() : value;
  }
  return defaultPathSerializer({ path, url: meta.path });
}

/** Options for {@link buildOperationUrl}. */
export interface BuildOperationUrlOptions {
  /**
   * Set when the client runs in exact-address mode (`CAMUNDA_REST_ADDRESS_EXACT`):
   * the base URL is then used verbatim for every operation, as the client does.
   */
  readonly restAddressExact?: boolean;
}

/**
 * Build the full request URL of an operation from the client's REST base URL (e.g.
 * `http://host:8080/v2`), resolving the operation's `server` the same way the client
 * does: for `server: 'root'` a trailing `/v2` is stripped from the base, unless
 * `restAddressExact` is set. The base is otherwise joined verbatim, exactly as the
 * client joins it, so a trailing slash is preserved.
 */
export function buildOperationUrl<Op extends OperationId>(
  op: Op,
  params: PathParamsOf<Op>,
  restBaseUrl: string,
  options: BuildOperationUrlOptions = {}
): string {
  const path = buildOperationPath(op, params);
  const meta: OperationMeta = operations[op];
  let base = restBaseUrl;
  if (meta.server === 'root' && !options.restAddressExact) {
    base = base.replace(/\/v2\/?$/i, '');
  }
  // Join exactly as the client does (base + path, no slash normalisation), so the
  // preview matches the real request even for a base with a trailing slash.
  return base + path;
}

/** The request {@link buildOperationRequest} derives from an operation input. */
export interface OperationRequest {
  /** Upper-case HTTP method. */
  readonly method: OperationMeta['method'];
  /** Full URL, including the serialised query string when query parameters are set. */
  readonly url: string;
  /**
   * The request body (unserialised): the input without its path and query parameters.
   * `undefined` when the operation takes no body.
   */
  readonly body: Record<string, unknown> | undefined;
}

/**
 * Serialise query parameters exactly as the client's default query serialiser
 * (`createQuerySerializer` in src/gen/client/utils.gen.ts: arrays form/explode,
 * objects deepObject/explode, reserved characters encoded), without importing the
 * client runtime so `./operations` stays small.
 */
function serializeOperationQuery(query: Record<string, unknown>): string {
  const search: string[] = [];
  for (const name in query) {
    const value = query[name];
    if (value === undefined || value === null) continue;
    let part: string;
    if (Array.isArray(value)) {
      part = serializeArrayParam({
        allowReserved: false,
        explode: true,
        name,
        style: 'form',
        value,
      });
    } else if (typeof value === 'object') {
      part = serializeObjectParam({
        allowReserved: false,
        explode: true,
        name,
        style: 'deepObject',
        value: value as Record<string, unknown>,
      });
    } else {
      part = serializePrimitiveParam({ allowReserved: false, name, value: value as string });
    }
    if (part) search.push(part);
  }
  return search.join('&');
}

/**
 * Split a flattened `CamundaClient` method input into the HTTP request the client
 * sends: path parameters go into the URL path, query parameters into the query
 * string (serialised as the client does), and the remaining fields form the body.
 *
 * ```ts
 * buildOperationRequest('searchVariables', { truncateValues: false, filter: {} }, 'http://host:8080/v2');
 * // { method: 'POST', url: 'http://host:8080/v2/variables/search?truncateValues=false', body: { filter: {} } }
 * ```
 *
 * The body is returned as given; client-side defaults (e.g. a configured default
 * tenant id) are not applied.
 */
export function buildOperationRequest<Op extends OperationId>(
  op: Op,
  input: Record<string, unknown> | undefined,
  restBaseUrl: string,
  options: BuildOperationUrlOptions = {}
): OperationRequest {
  const meta: OperationMeta | undefined = Object.hasOwn(operations, op)
    ? operations[op]
    : undefined;
  if (!meta) throw new Error(`Unknown operation: ${String(op)}`);
  const rest: Record<string, unknown> = { ...(input ?? {}) };
  const pathValues: Record<string, unknown> = {};
  for (const name of meta.pathParams) {
    pathValues[name] = rest[name];
    delete rest[name];
  }
  const query: Record<string, unknown> = {};
  for (const name of meta.queryParams) {
    if (rest[name] !== undefined) query[name] = rest[name];
    delete rest[name];
  }
  let url = buildOperationUrl(op, pathValues as PathParamsOf<Op>, restBaseUrl, options);
  const search = serializeOperationQuery(query);
  if (search) url += `?${search}`;
  // Body-only operations pass the input straight through as the body, so an omitted
  // input stays undefined (no payload); operations that destructure path/query
  // parameters always send the remaining fields, as the client does.
  const bodyOnly = meta.pathParams.length === 0 && meta.queryParams.length === 0;
  const body =
    meta.requestBodyContentTypes.length === 0
      ? undefined
      : bodyOnly && input === undefined
        ? undefined
        : rest;
  return { method: meta.method, url, body };
}
