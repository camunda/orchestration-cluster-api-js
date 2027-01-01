import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = process.cwd();
const METADATA_PATH = path.join(ROOT, 'external-spec/bundled/spec-metadata.json');
const BUNDLED_SPEC_PATH = path.join(ROOT, 'external-spec/bundled/rest-api.bundle.json');
const TEMPLATE_FILE = path.join(ROOT, 'src/template/CamundaClient.template.ts');
const CLASS_FILE = path.join(ROOT, 'src/gen/CamundaClient.ts');
const SDK_GEN_PATH = path.join(ROOT, 'src/gen/sdk.gen.ts');
const OPS_FILE = path.join(ROOT, 'src/gen/operations.gen.ts');
const OP_SCHEMAS_DIR = path.join(ROOT, 'src/gen/zod');

/**
 * Turn a line of a generated method body into the equivalent line of the standalone
 * function: one indent level less, and `this` replaced by the core's runtime view.
 */
function toFunctionBody(line: string): string {
  return line
    .replace(/^ {2}/, '')
    .replace(/\(this as any\)/g, '(rt as any)')
    .replace(/\bthis\._isVoidResponse\(/g, '_isVoidResponse(')
    .replace(/\bthis\./g, 'rt.');
}

type SpecSchema = Record<string, unknown>;

/** The default-tenant fields `camunda-schema-bundler` (>= 2.5.1) writes per operation. */
export interface TenantMetadata {
  optionalTenantIdInBody?: boolean;
  optionalTenantIdInBodyVariants?: string[];
  optionalTenantIdsInBody?: boolean;
}

/**
 * Decide default-tenant injection for one operation from its spec-metadata
 * entry (issue #707). The bundler owns the spec analysis; this only turns its
 * flags into the runtime matcher the generated code uses:
 *
 * - `optionalTenantIdInBody` true → every body the operation accepts carries
 *   an optional `tenantId` (including inline bodies such as `createDeployment`,
 *   which have no named variant), so inject unconditionally (`[[]]`).
 * - otherwise, if `optionalTenantIdInBodyVariants` lists union variants, inject
 *   only when the body sent is one of them. Each named variant is recognised at
 *   runtime by its sorted required property names (resolved from the bundled
 *   spec's component schemas), so `suspendProcessDefinitions` injects on its
 *   by-id variant and not its by-key one.
 * - `optionalTenantIdsInBody` → inject `[defaultTenantId]` (activateJobs).
 */
export function tenantInjectionFromMetadata(
  op: TenantMetadata,
  schemas: Record<string, SpecSchema>
): {
  optionalTenantIdInBody: boolean;
  optionalTenantIdVariants: string[][];
  optionalTenantIdsInBody: boolean;
} {
  const optionalTenantIdsInBody = !!op.optionalTenantIdsInBody;
  if (op.optionalTenantIdInBody) {
    return {
      optionalTenantIdInBody: true,
      optionalTenantIdVariants: [[]],
      optionalTenantIdsInBody,
    };
  }
  const names = op.optionalTenantIdInBodyVariants ?? [];
  const variants = names.map((name) => {
    const schema = schemas[name];
    if (!schema) {
      throw new Error(`[class-gen] optionalTenantIdInBodyVariants names unknown schema ${name}`);
    }
    return requiredPropsOf(schema, schemas);
  });
  return {
    optionalTenantIdInBody: variants.length > 0,
    optionalTenantIdVariants: variants,
    optionalTenantIdsInBody,
  };
}

/** Sorted required property names of a schema, merged through `$ref` and `allOf`. */
function requiredPropsOf(schema: SpecSchema, schemas: Record<string, SpecSchema>): string[] {
  const required = new Set<string>();
  const visit = (raw: SpecSchema | undefined, depth: number) => {
    const s =
      raw && typeof raw['$ref'] === 'string'
        ? schemas[(raw['$ref'] as string).split('/').pop()!]
        : raw;
    if (!s || depth > 10) return;
    for (const r of (s['required'] as string[] | undefined) ?? []) required.add(r);
    for (const part of (s['allOf'] as SpecSchema[] | undefined) ?? []) visit(part, depth + 1);
  };
  visit(schema, 0);
  return [...required].sort();
}

/**
 * Operation ids whose request body is declared but not required
 * (`requestBody.required !== true`). Callers may omit the body (issue #393).
 */
export function loadOptionalBodyOps(specPath: string = BUNDLED_SPEC_PATH): Set<string> {
  const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'));
  const out = new Set<string>();
  for (const item of Object.values<any>(spec?.paths || {})) {
    for (const op of Object.values<any>(item || {})) {
      if (op?.operationId && op.requestBody && op.requestBody.required !== true)
        out.add(op.operationId);
    }
  }
  return out;
}

/**
 * Operation ids whose request body declares content types but no schema
 * (e.g. cancel/resume/suspendBatchOperation). The destructured rest of the input
 * is always `{}` for these, so they must send no body rather than `{}` (issue #862).
 */
export function loadSchemalessBodyOps(specPath: string = BUNDLED_SPEC_PATH): Set<string> {
  const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'));
  const out = new Set<string>();
  for (const item of Object.values<any>(spec?.paths || {})) {
    for (const op of Object.values<any>(item || {})) {
      const content = op?.requestBody?.content;
      if (!content || typeof content !== 'object' || !op.operationId) continue;
      const entries = Object.values<any>(content);
      if (entries.length && entries.every((c) => !c?.schema)) out.add(op.operationId);
    }
  }
  return out;
}

function loadComponentSchemas(): Record<string, SpecSchema> {
  const spec = JSON.parse(fs.readFileSync(BUNDLED_SPEC_PATH, 'utf8'));
  return (spec?.components?.schemas || {}) as Record<string, SpecSchema>;
}

const MARK_TYPES_START = '// === AUTO-GENERATED CAMUNDA SUPPORT TYPES START ===';
const MARK_TYPES_END = '// === AUTO-GENERATED CAMUNDA SUPPORT TYPES END ===';
const MARK_METHODS_START = '// === AUTO-GENERATED CAMUNDA METHODS START ===';
const MARK_METHODS_END = '// === AUTO-GENERATED CAMUNDA METHODS END ===';

// Mirrors JOB_COMMAND_OPERATIONS in src/runtime/retry.ts.
const JOB_COMMAND_OPS = new Set(['completeJob', 'failJob', 'throwJobError']);

// Lease bookkeeping reads a snapshot of the request the operation actually sends (the
// validated envelope, path last so the path's jobKey wins), taken when the call is invoked:
// a caller mutating its input while validation or the request is pending must not redirect
// the bookkeeping to a different job than the one targeted.
const LEASE_SNAPSHOT = '{ ...envelope.body, ...envelope.path }';

// Job commands hand their body (jobKey, jobLeaseToken), the caller signal and the per-call
// job-command retry options to the lease-fencing retry rule (issue #744).
function jobCommandOpt(opId: string): string {
  return JOB_COMMAND_OPS.has(opId)
    ? `, jobCommand: { body: ${LEASE_SNAPSHOT}, signal, retry: _jobCommandRetry }`
    : '';
}

// Mirrors INITIATING_OPERATIONS in src/runtime/retry.ts (tests/initiation-limiter.test.ts cancels
// every one). They may queue in the initiation limiter, so they pass the caller's cancellation.
const INITIATING_OPS = new Set([
  'createProcessInstance',
  'createDeployment',
  'publishMessage',
  'broadcastSignal',
]);

function initiatingOpt(opId: string): string {
  return INITIATING_OPS.has(opId) ? ', signal' : '';
}

// Operations the job-lease registry hooks per HTTP attempt (activation registration,
// timeout-change invalidation, batch barrier): see src/runtime/jobLeaseRegistry.ts.
// Mirrors LEASE_TRACKED_OPERATIONS in src/runtime/jobLeaseRegistry.ts.
const LEASE_TRACKED_OPS = new Set(['activateJobs', 'updateJob', 'updateJobsBatchOperation']);

function leaseOpt(opId: string): string {
  return LEASE_TRACKED_OPS.has(opId) ? `, lease: { input: ${LEASE_SNAPSHOT}, signal }` : '';
}

function isExempt(opId: string): boolean {
  // Exempt operations: job completion / failure / throwing BPMN error (names sanitized already),
  // and the probe operations that deliver a probe's answer. createProbe holds its permit until a
  // worker answers, so with the answer path gated behind the same permit it could never complete.
  return [
    'completeJob',
    'failJob',
    'throwJobError',
    'completeUserTask',
    'activateProbes',
    'answerProbe',
  ].includes(opId);
}

async function main() {
  if (!fs.existsSync(METADATA_PATH)) {
    throw new Error('[class-gen] spec-metadata.json missing');
  }
  if (!fs.existsSync(TEMPLATE_FILE)) {
    throw new Error('[class-gen] Template missing, skipping');
  }
  const metadata = JSON.parse(fs.readFileSync(METADATA_PATH, 'utf8'));
  const tpl = fs.readFileSync(TEMPLATE_FILE, 'utf8');
  const tS = tpl.indexOf(MARK_TYPES_START),
    tE = tpl.indexOf(MARK_TYPES_END),
    mS = tpl.indexOf(MARK_METHODS_START),
    mE = tpl.indexOf(MARK_METHODS_END);
  if ([tS, tE, mS, mE].some((i) => i === -1) || tE < tS || mE < mS) {
    throw new Error('[class-gen] Markers missing');
  }

  // Underlying docs
  const docs: Record<string, string> = {};
  if (fs.existsSync(SDK_GEN_PATH)) {
    const sdk = fs.readFileSync(SDK_GEN_PATH, 'utf8');
    const re = /\n\/\*\*([\s\S]*?)\*\/\nexport const (\w+)\s*=\s*</g;
    let m;
    while ((m = re.exec(sdk))) docs[m[2]] = `/**${m[1]}*/`;
  }
  // Collect available exported zod response schema names to avoid emitting invalid references
  const availableSchemas = new Set<string>();
  const voidResponses = new Set<string>();
  const ZOD_GEN_PATH = path.join(ROOT, 'src/gen/zod.gen.ts');
  if (fs.existsSync(ZOD_GEN_PATH)) {
    const zsrc = fs.readFileSync(ZOD_GEN_PATH, 'utf8');
    const rResp = /export const (z[A-Z][A-Za-z0-9_]*)\s*=\s*([^;]+);/g;
    let mm;
    while ((mm = rResp.exec(zsrc))) {
      const name = mm[1];
      const rhs = mm[2];
      availableSchemas.add(name);
      // Only classify as void if the schema is pure z.void(), not a z.union
      // that happens to contain z.void() alongside data types (e.g. 200+204).
      if (/z\.void\s*\(\)/.test(rhs) && !/z\.union\s*\(/.test(rhs)) voidResponses.add(name);
    }
  }

  interface OpMeta {
    opId: string;
    hasBody: boolean;
    bodyOnly: boolean;
    summary?: string;
    description?: string;
    tags?: string[];
    originalOpId: string;
    unionBodies: string[];
    eventual: boolean;
    verb: string;
    pathParams: string[];
    queryParams: Array<{ name: string; required: boolean }>;
    optionalTenantIdInBody: boolean;
    optionalTenantIdVariants: string[][];
    optionalTenantIdsInBody: boolean;
    schemalessBody: boolean;
    bodyOptional: boolean;
  }
  const ops: OpMeta[] = [];
  const componentSchemas = loadComponentSchemas();
  const schemalessBodyOps = loadSchemalessBodyOps();
  const optionalBodyOps = loadOptionalBodyOps();
  for (const op of metadata.operations) {
    const originalId = op.operationId;
    const opId = sanitize(originalId);
    const tenant = tenantInjectionFromMetadata(op, componentSchemas);
    ops.push({
      opId,
      hasBody: op.hasRequestBody,
      bodyOnly: op.bodyOnly,
      summary: op.summary,
      description: op.description,
      tags: op.tags,
      originalOpId: originalId,
      unionBodies: (op.requestBodyUnionRefs || []).map((r: string) => sanitize(r)),
      eventual: op.eventuallyConsistent,
      verb: op.method.toLowerCase(),
      pathParams: op.pathParams || [],
      queryParams: op.queryParams || [],
      schemalessBody: schemalessBodyOps.has(originalId),
      bodyOptional: op.hasRequestBody && optionalBodyOps.has(originalId),
      ...tenant,
    });
  }
  ops.sort((a, b) => a.opId.localeCompare(b.opId));

  const support: string[] = [];
  support.push('// Generated');
  support.push(`// Operations: ${ops.length}`);
  support.push('type _RawReturn<F> = F extends (...a:any)=>Promise<infer R> ? R : never;');
  support.push(
    'type _DataOf<F> = Exclude<_RawReturn<F> extends { data: infer D } ? D : _RawReturn<F>, undefined>;'
  );
  for (const o of ops) {
    support.push(`type ${o.opId}Options = Parameters<typeof Sdk.${o.opId}>[0];`);
    if (o.hasBody)
      support.push(
        `type ${o.opId}Body = (NonNullable<${o.opId}Options> extends { body?: infer B } ? B : never);`
      );
    // Path & query param extracted types (individual)
    for (const pp of o.pathParams)
      support.push(
        `type ${o.opId}PathParam_${pp} = (NonNullable<${o.opId}Options> extends { path: { ${pp}: infer P } } ? P : any);`
      );
    for (const qp of o.queryParams)
      support.push(
        `type ${o.opId}QueryParam_${qp.name} = (NonNullable<${o.opId}Options> extends { query?: { ${qp.name}?: infer Q } } ? Q : any);`
      );
    // Build unified Input type (domain-only).
    const pieces: string[] = [];
    if (o.pathParams.length || o.queryParams.length || o.hasBody) {
      // An optional body combined with required path/query inputs (issue #393): the body
      // fields are flattened into the input, so allow either the full body or none of it.
      const bodyMayBeOmitted =
        o.bodyOptional && (o.pathParams.length > 0 || o.queryParams.length > 0);
      if (o.hasBody)
        pieces.push(
          bodyMayBeOmitted
            ? `(${o.opId}Body | { [K in keyof ${o.opId}Body]?: never })`
            : `${o.opId}Body`
        );
      const extras: string[] = [];
      for (const pp of o.pathParams) extras.push(`${pp}: ${o.opId}PathParam_${pp}`);
      for (const qp of o.queryParams)
        extras.push(`${qp.name}${qp.required ? '' : '?'}: ${o.opId}QueryParam_${qp.name}`);
      if (extras.length) pieces.push(`{ ${extras.join('; ')} }`);
      if (o.opId === 'createDeployment') {
        // Enforce File[] resources at the public input surface (Blob not allowed)
        // createDeploymentBody comes from generated SDK types (still broad); override here.
        support.push(
          `export type ${o.opId}Input = Omit<${o.opId}Body, 'resources'> & { resources: File[] };`
        );
      } else {
        support.push(`export type ${o.opId}Input = ${pieces.join(' & ')};`);
      }
    } else {
      support.push(`export type ${o.opId}Input = void;`);
    }
    if (o.eventual)
      support.push(`/** Management of eventual consistency **/
export type ${o.opId}Consistency = { 
/** Management of eventual consistency tolerance. Set waitUpToMs to 0 to ignore eventual consistency. pollInterval is 500ms by default. */
    consistency: ConsistencyOptions<_DataOf<typeof Sdk.${o.opId}>> 
};`);
  }

  // Generate static VOID_RESPONSES set so _isVoidResponse doesn't need runtime zod access
  const voidEntries = [...voidResponses].map((n) => `'${n}'`).join(', ');
  support.push(`const VOID_RESPONSES = new Set([${voidEntries}]);`);

  // Extended deployment result (public) - built atop generated REST types
  support.push(
    '/** Extended deployment result with typed buckets for direct access to deployed artifacts. */'
  );
  support.push(
    'export interface ExtendedDeploymentResult extends _DataOf<typeof Sdk.createDeployment> {'
  );
  support.push(
    '  processes: Array<NonNullable<_DataOf<typeof Sdk.createDeployment>["deployments"][number]["processDefinition"]>>;'
  );
  support.push(
    '  decisions: Array<NonNullable<_DataOf<typeof Sdk.createDeployment>["deployments"][number]["decisionDefinition"]>>;'
  );
  support.push(
    '  decisionRequirements: Array<NonNullable<_DataOf<typeof Sdk.createDeployment>["deployments"][number]["decisionRequirements"]>>;'
  );
  support.push(
    '  forms: Array<NonNullable<_DataOf<typeof Sdk.createDeployment>["deployments"][number]["form"]>>;'
  );
  support.push(
    '  resources: Array<NonNullable<_DataOf<typeof Sdk.createDeployment>["deployments"][number]["resource"]>>;'
  );
  support.push('}');

  const methods: string[] = [];
  /** Standalone per-operation functions (src/gen/operations.gen.ts). */
  const fns: string[] = [];
  /** operationId -> zod schema names its function validates with. */
  const opSchemaModules = new Map<string, string[]>();
  methods.push(
    '  // Generated methods: each delegates to its standalone function in operations.gen.ts'
  );
  // (createDeployment) enrichment handled inline per-call; types above exported
  for (const o of ops) {
    let jsdoc = forwardJsDoc(o, docs);
    if (jsdoc && o.eventual) {
      jsdoc = jsdoc.replace(
        /\n \* @tags[^\n]*\n/,
        (m) =>
          m +
          ' * @consistency eventual - this endpoint is backed by data that is eventually consistent with the system state.\n'
      );
      if (!/@consistency eventual/.test(jsdoc)) {
        jsdoc = jsdoc.replace(
          /\*\/$/,
          ' * @consistency eventual - this endpoint is backed by data that is eventually consistent with the system state.\n */'
        );
      }
    }
    if (jsdoc) {
      // augment createDeployment doc with enrichment mention
      if (o.opId === 'createDeployment') {
        jsdoc = jsdoc.replace(
          /\* @tags Resource/,
          '* @tags Resource\n * @returns Enriched deployment result with typed arrays (processes, decisions, decisionRequirements, forms, resources).'
        );
      }
      methods.push(indent(jsdoc, 2));
    }
    // Method signature (single unified input)
    const returnType =
      o.opId === 'createDeployment' ? 'ExtendedDeploymentResult' : `_DataOf<typeof Sdk.${o.opId}>`;
    const hasInput = Boolean(o.hasBody || o.pathParams.length || o.queryParams.length);
    const cmParam = `/** Management of eventual consistency **/ consistencyManagement: ${o.opId}Consistency`;
    // Input may be omitted when the spec says the body is optional and there are no
    // required path/query params (issue #393). An optional positional parameter cannot
    // precede the required consistency parameter, so eventual ops take `| undefined`.
    const inputOptional =
      o.hasBody &&
      o.bodyOptional &&
      o.pathParams.length === 0 &&
      o.queryParams.every((q) => !q.required);
    const inputParam = !inputOptional
      ? `input: ${o.opId}Input`
      : o.eventual
        ? `input: ${o.opId}Input | undefined`
        : `input?: ${o.opId}Input`;
    const publicParams = [
      ...(hasInput ? [inputParam] : []),
      ...(o.eventual ? [cmParam] : []),
      'options?: OperationOptions',
    ].join(', ');
    const implParams = [
      hasInput ? 'arg: any' : 'arg?: any',
      ...(o.eventual ? [cmParam] : []),
      'options?: OperationOptions',
    ].join(', ');
    // No-input operations: the class method keeps its historical `(arg?, options?)`
    // implementation signature (arg is unused, so `client.op({ retry })` binds the
    // options object to `arg`). The standalone function takes no input parameter,
    // so `op(core, { retry })` applies the options. The class forwards its own
    // `options` parameter, preserving its existing behaviour exactly.
    const fnImplParams = hasInput ? implParams : publicParams;
    // A no-input method called with its public shape `(options)` binds them to `arg`.
    // Its `retry` setting stays ignored (historical behaviour), but caller headers
    // (e.g. a W3C `traceparent`) must still be sent, so forward them.
    const noInputOptions =
      !hasInput && !o.eventual
        ? "options ?? (arg && typeof arg === 'object' && arg.headers ? { headers: arg.headers } : undefined)"
        : 'options';
    const forwardArgs = [
      ...(hasInput ? ['arg'] : []),
      ...(o.eventual ? ['consistencyManagement'] : []),
      noInputOptions,
    ].join(', ');
    methods.push(`  ${o.opId}(${publicParams}): CancelablePromise<${returnType}>;`);
    methods.push(`  ${o.opId}(${implParams}): CancelablePromise<any> {`);
    // Everything pushed from here to the closing brace is the operation body. It is
    // moved into the standalone function below; the method only delegates.
    const bodyStart = methods.length;
    if (o.eventual) {
      methods.push(
        '    if (!consistencyManagement) throw new Error("Missing consistencyManagement parameter for eventually consistent endpoint");'
      );
      methods.push('    const useConsistency = consistencyManagement.consistency;');
    }
    methods.push('    return toCancelable(async signal => {');
    // Build envelope
    if (JOB_COMMAND_OPS.has(o.originalOpId)) {
      // Snapshot the caller-owned job-command retry bag (own enumerable keys, including the
      // JOB_LEASE_HANDLE symbol) before the first validation await: a caller mutating or
      // replacing it while validation is pending must not redirect the lease fencing.
      methods.push(
        '      const _jobCommandRetry = options?.jobCommandRetry ? Object.assign({}, options.jobCommandRetry) : undefined;'
      );
    }
    const hasInputs = o.hasBody || o.pathParams.length || o.queryParams.length;
    if (hasInputs) {
      // Destructure and separate
      const queryParamNames = o.queryParams.map((q) => q.name);
      const allParamNames = [...o.pathParams, ...queryParamNames];
      if (o.hasBody) {
        if (allParamNames.length) {
          methods.push(`      const { ${allParamNames.join(', ')}, ..._body } = arg || {};`);
        } else {
          methods.push('      const _body = arg;');
        }
      } else if (allParamNames.length) {
        methods.push(`      const { ${allParamNames.join(', ')} } = arg || {};`);
      }
      methods.push('      let envelope: any = {};');
      if (o.pathParams.length)
        methods.push(`      envelope.path = { ${o.pathParams.join(', ')} };`);
      if (o.queryParams.length)
        methods.push(`      envelope.query = { ${queryParamNames.join(', ')} };`);
      if (o.hasBody && o.schemalessBody) {
        // No body schema: never send the leftover `{}` from destructuring (issue #862).
        methods.push(
          "      envelope.body = _body && typeof _body === 'object' && Object.values(_body).some((v) => v !== undefined) ? _body : undefined;"
        );
      } else if (o.hasBody && o.bodyOptional && allParamNames.length) {
        // Optional body flattened next to path/query params: send no body when the caller
        // supplied no body fields, instead of the leftover `{}` from destructuring (#393).
        methods.push(
          "      envelope.body = _body && typeof _body === 'object' && Object.values(_body).some((v) => v !== undefined) ? _body : undefined;"
        );
      } else if (o.hasBody) methods.push('      envelope.body = _body;');
      if (
        o.hasBody &&
        (LEASE_TRACKED_OPS.has(o.originalOpId) || JOB_COMMAND_OPS.has(o.originalOpId))
      ) {
        // Own the outgoing payload: the destructured rest is only a shallow copy, so nested
        // caller data (changeset, variables) would still be shared. A caller mutation during a
        // validation / send-gate / backpressure wait must not change what is sent relative to
        // what the lease bookkeeping tracked (issue #1025, PR #1088 review round 9).
        methods.push(
          `      if (envelope.body !== undefined) envelope.body = _snapshotPayload(envelope.body, ${JSON.stringify(o.originalOpId)});`
        );
      }
      if (o.hasBody && o.optionalTenantIdInBody) {
        // Inject into a shallow copy: envelope.body aliases the caller's input, so
        // mutating it would leak the default tenant into reused inputs and throw on
        // frozen inputs. See issue #647 / PR #648 review.
        // The variant list scopes injection to the body shapes that actually carry
        // an optional tenantId: a union body (e.g. suspendProcessDefinitions)
        // injects on its by-id variant but not its by-key variant. See issue #704.
        methods.push(
          `      if (_bodyHasOptionalTenantIdVariant(envelope.body, ${JSON.stringify(o.optionalTenantIdVariants)})) {`
        );
        methods.push(
          '        envelope.body = { ...envelope.body, tenantId: this._config.defaultTenantId };'
        );
        methods.push(
          "        this._log.trace(() => ['tenant.default.inject', { op: '" +
            o.originalOpId +
            "', tenant: this._config.defaultTenantId }]);"
        );
        methods.push('      }');
      }
      if (o.hasBody && o.optionalTenantIdsInBody) {
        // Inject [defaultTenantId] when caller omits tenantIds (or passes empty array).
        // Only inject when a default tenant is configured — otherwise leave the field
        // absent so downstream behavior matches "no default" semantics. See issue #170.
        // With tenantFilter ASSIGNED the server ignores tenantIds, so leave them alone (#647).
        methods.push(
          `      if (${o.bodyOptional ? '(envelope.body === undefined || envelope.body)' : 'envelope.body'} && envelope.body?.tenantFilter !== 'ASSIGNED' && this._config.defaultTenantId !== undefined && this._config.defaultTenantId !== null && (!Array.isArray(envelope.body?.tenantIds) || envelope.body.tenantIds.length === 0)) {`
        );
        // Shallow copy, same aliasing rationale as the singular tenantId case above.
        methods.push(
          '        envelope.body = { ...envelope.body, tenantIds: [this._config.defaultTenantId] };'
        );
        methods.push(
          "        this._log.trace(() => ['tenant.default.inject', { op: '" +
            o.originalOpId +
            "', tenantIds: [this._config.defaultTenantId] }]);"
        );
        methods.push('      }');
      }
      // Request validation against the full envelope (lazy-loads zod schemas on first use).
      // hey-api 0.86 emits a single `z<OpId>Data` envelope schema; hey-api 0.96+ splits this into
      // `z<OpId>Body` / `z<OpId>Path` / `z<OpId>Query`. We emit different validation code per case:
      //   * Data present     → validate the full envelope (path + query + body together).
      //   * Per-part schemas → validate each present envelope slot against its own schema and
      //                        assign the parsed value back, so strict-mode coercion and defaults
      //                        still apply to path and query params, not just the body.
      //   * Neither          → no-op (gateRequest accepts an undefined schema).
      // Keeping the Data branch means this generator-only patch stays safe to backport to
      // branches still pinned to hey-api 0.86. See issue #405 for the coverage regression that
      // the per-part branch restores (0.96+ initially validated the body only, silently dropping
      // path and query validation for every operation).
      const opCap = o.opId.charAt(0).toUpperCase() + o.opId.slice(1);
      const dataName = `z${opCap}Data`;
      const useDataEnvelope = availableSchemas.has(dataName);
      // Envelope slot → per-part schema name, in the order the slots are assigned above.
      const partSchemas: Array<{ slot: 'body' | 'path' | 'query'; schema: string }> = [];
      for (const slot of ['body', 'path', 'query'] as const) {
        const name = `z${opCap}${slot.charAt(0).toUpperCase()}${slot.slice(1)}`;
        if (availableSchemas.has(name)) partSchemas.push({ slot, schema: name });
      }
      methods.push(`      if (this._validation.settings.req !== 'none') {`);
      methods.push(`        const _schemas = await this._loadSchemas();`);
      if (useDataEnvelope) {
        methods.push(
          `        const maybe = await this._validation.gateRequest('${o.originalOpId}', _schemas.${dataName}, envelope);`
        );
        methods.push(`        if (this._validation.settings.req === 'strict') envelope = maybe;`);
      } else if (partSchemas.length) {
        for (const { slot, schema } of partSchemas) {
          const local = `maybe${slot.charAt(0).toUpperCase()}${slot.slice(1)}`;
          methods.push(`        if (envelope.${slot} !== undefined) {`);
          methods.push(
            `          const ${local} = await this._validation.gateRequest('${o.originalOpId}', _schemas.${schema}, envelope.${slot});`
          );
          methods.push(
            `          if (this._validation.settings.req === 'strict') envelope.${slot} = ${local};`
          );
          methods.push(`        }`);
        }
      } else {
        methods.push(
          `        await this._validation.gateRequest('${o.originalOpId}', undefined, envelope);`
        );
      }
      methods.push('      }');
      // Build options for SDK call
      methods.push(
        '      const opts: any = { client: this._client, signal, throwOnError: false };'
      );
      // Per-call extra headers (e.g. W3C `traceparent` from the /effect tracing bridge).
      methods.push('      if (options?.headers) opts.headers = { ...options.headers };');
      if (o.pathParams.length) methods.push('      if (envelope.path) opts.path = envelope.path;');
      if (o.queryParams.length)
        methods.push('      if (envelope.query) opts.query = envelope.query;');
      if (o.hasBody)
        methods.push('      if (envelope.body !== undefined) opts.body = envelope.body;');
      methods.push(`      const call = async () => {`);
      methods.push(`        try {`);
      methods.push(`        const _raw = await Sdk.${o.opId}(opts);`);
      methods.push(
        `        let data = this._evaluateResponse(_raw, '${o.originalOpId}', (resp: any) => {`
      );
      methods.push('          const st = resp.status ?? resp.response?.status;');
      methods.push('          if (!st) return undefined;');
      methods.push('          const candidate = st === 429 || st === 503 || st === 500;');
      methods.push('          if (!candidate) return undefined;');
      methods.push('          let prob: any = undefined;');
      methods.push(
        "          if (resp.error && typeof resp.error === 'object') prob = resp.error;"
      );
      methods.push(
        "          const err: any = new Error((prob && (prob.title || prob.detail)) ? (prob.title || prob.detail) : ('HTTP ' + st));"
      );
      methods.push("          err.status = st; err.name = 'HttpSdkError';");
      methods.push(
        "          if (prob) { for (const k of ['type','title','detail','instance']) if (prob[k] !== undefined) err[k] = prob[k]; }"
      );
      methods.push(
        "          const isBp = (st === 429) || (st === 503 && err.title === 'RESOURCE_EXHAUSTED') || (st === 500 && (typeof err.detail === 'string' && /RESOURCE_EXHAUSTED/.test(err.detail)));"
      );
      methods.push('          if (!isBp) err.nonRetryable = true;');
      methods.push('          return err;');
      methods.push('        });');
      methods.push(
        `        const _respSchemaName = 'z${o.opId.charAt(0).toUpperCase() + o.opId.slice(1)}Response';`
      );
      methods.push('        if (this._isVoidResponse(_respSchemaName)) {');
      methods.push('          data = undefined;');
      methods.push('        }');
      // Response validation (guarded) occurs BEFORE any enrichment so fanatical mode sees raw spec shape
      const respName = `z${o.opId.charAt(0).toUpperCase() + o.opId.slice(1)}Response`;
      if (availableSchemas.has(respName)) {
        methods.push("        if (this._validation.settings.res !== 'none') {");
        methods.push(`          const _schemas = await this._loadSchemas();`);
        methods.push(`          const _schema = _schemas.${respName};`);
        methods.push('          if (_schema) {');
        methods.push(
          `            const maybeR = await this._validation.gateResponse('${o.originalOpId}', _schema, data);`
        );
        methods.push("            if (this._validation.settings.res === 'strict') data = maybeR;");
        methods.push('          }');
        methods.push('        }');
      }
      if (o.opId === 'createDeployment') {
        methods.push(
          '        // Enrich deployment response AFTER validation to avoid fanatical extras errors'
        );
        methods.push('        if (data) {');
        methods.push('          const base = data as _DataOf<typeof Sdk.createDeployment>;');
        methods.push(
          '          const ext: ExtendedDeploymentResult = { ...base, processes: [], decisions: [], decisionRequirements: [], forms: [], resources: [] };'
        );
        methods.push('          if (Array.isArray(base.deployments)) {');
        methods.push('            for (const d of base.deployments) {');
        methods.push(
          '              if (d?.processDefinition) ext.processes.push(d.processDefinition);'
        );
        methods.push(
          '              if (d?.decisionDefinition) ext.decisions.push(d.decisionDefinition);'
        );
        methods.push(
          '              if (d?.decisionRequirements) ext.decisionRequirements.push(d.decisionRequirements);'
        );
        methods.push('              if (d?.form) ext.forms.push(d.form);');
        methods.push('              if (d?.resource) ext.resources.push(d.resource);');
        methods.push('            }');
        methods.push('          }');
        methods.push('          data = ext;');
        methods.push('        }');
      }
      methods.push('        return data;');
      methods.push('        } catch(e) {');
      methods.push('          // Defer normalization to outer executeWithHttpRetry boundary');
      methods.push('          throw e;');
      methods.push('        }');
      methods.push('      };');
      if (o.eventual) {
        methods.push('      const invoke = () => toCancelable(()=>call());');
        methods.push(
          `      if (useConsistency) return eventualPoll('${o.originalOpId}', ${o.verb === 'get'}, invoke, { ...useConsistency, logger: this._log, clock: this._clock, random: this._random, pollDefaultMs: this._config.eventual?.pollDefaultMs });`
        );
        methods.push('      return invoke();');
      } else {
        // Inject HTTP retry wrapper
        methods.push(
          `      return this._invokeWithRetry(() => call(), { opId: '${o.originalOpId}', exempt: ${isExempt(o.opId)}, retryOverride: options?.retry${jobCommandOpt(o.originalOpId)}${leaseOpt(o.originalOpId)}${initiatingOpt(o.originalOpId)} });`
        );
      }
    } else {
      // No-input operation
      methods.push(
        '      const opts: any = { client: this._client, signal, throwOnError: false };'
      );
      // Per-call extra headers (e.g. W3C `traceparent` from the /effect tracing bridge).
      methods.push('      if (options?.headers) opts.headers = { ...options.headers };');
      methods.push('      const call = async () => {');
      methods.push('        try {');
      methods.push(`        const _raw = await Sdk.${o.opId}(opts as any);`);
      methods.push(
        `        let data = this._evaluateResponse(_raw, '${o.originalOpId}', (resp: any) => {`
      );
      methods.push('          const st = resp.status ?? resp.response?.status;');
      methods.push('          if (!st) return undefined;');
      methods.push('          const candidate = st === 429 || st === 503 || st === 500;');
      methods.push('          if (!candidate) return undefined;');
      methods.push('          let prob: any = undefined;');
      methods.push(
        "          if (resp.error && typeof resp.error === 'object') prob = resp.error;"
      );
      methods.push(
        "          const err: any = new Error((prob && (prob.title || prob.detail)) ? (prob.title || prob.detail) : ('HTTP ' + st));"
      );
      methods.push("          err.status = st; err.name = 'HttpSdkError';");
      methods.push(
        "          if (prob) { for (const k of ['type','title','detail','instance']) if (prob[k] !== undefined) err[k] = prob[k]; }"
      );
      methods.push(
        "          const isBp = (st === 429) || (st === 503 && err.title === 'RESOURCE_EXHAUSTED') || (st === 500 && (typeof err.detail === 'string' && /RESOURCE_EXHAUSTED/.test(err.detail))); "
      );
      methods.push('          if (!isBp) err.nonRetryable = true;');
      methods.push('          return err;');
      methods.push('        });');
      methods.push(
        `        const _respSchemaName = 'z${o.opId.charAt(0).toUpperCase() + o.opId.slice(1)}Response';`
      );
      methods.push('        if (this._isVoidResponse(_respSchemaName)) {');
      methods.push('          data = undefined;');
      methods.push('        }');
      const respName2 = `z${o.opId.charAt(0).toUpperCase() + o.opId.slice(1)}Response`;
      if (availableSchemas.has(respName2)) {
        methods.push("        if (this._validation.settings.res !== 'none') {");
        methods.push(`          const _schemas = await this._loadSchemas();`);
        methods.push(`          const _schema = _schemas.${respName2};`);
        methods.push('          if (_schema) {');
        methods.push(
          `            const maybeR = await this._validation.gateResponse('${o.originalOpId}', _schema, data);`
        );
        methods.push("            if (this._validation.settings.res === 'strict') data = maybeR;");
        methods.push('          }');
        methods.push('        }');
      }
      methods.push('        return data;');
      methods.push('        } catch(e) {');
      methods.push('          throw e;');
      methods.push('        }');
      methods.push('      };');
      if (o.eventual) {
        methods.push('      const invoke = () => toCancelable(()=>call());');
        methods.push(
          `      if (useConsistency) return eventualPoll('${o.originalOpId}', true, invoke, { ...useConsistency, logger: (this as any)._log, clock: (this as any)._clock, random: (this as any)._random, pollDefaultMs: (this as any)._config?.eventual?.pollDefaultMs });`
        );
        methods.push('      return invoke();');
      } else {
        methods.push(
          `      return this._invokeWithRetry(() => call(), { opId: '${o.originalOpId}', exempt: ${isExempt(o.opId)}, retryOverride: options?.retry${jobCommandOpt(o.originalOpId)}${leaseOpt(o.originalOpId)}${initiatingOpt(o.originalOpId)} });`
        );
      }
    }
    // Job commands are not idempotent: tag their cancellation as outcome-unknown.
    methods.push(
      JOB_COMMAND_OPS.has(o.originalOpId)
        ? `    }, { jobCommand: '${o.originalOpId}', jobKey: arg?.jobKey });`
        : '    });'
    );
    const body = methods.splice(bodyStart);
    methods.push(`    return Ops.${o.opId}(this, ${forwardArgs});`);
    methods.push('  }');
    methods.push('');
    if (jsdoc) fns.push(jsdoc);
    fns.push(
      `export function ${o.opId}(core: CamundaCore, ${publicParams}): CancelablePromise<${returnType}>;`
    );
    fns.push(
      `export function ${o.opId}(core: CamundaCore, ${fnImplParams}): CancelablePromise<any> {`
    );
    fns.push('  const rt = core as unknown as OperationRuntime;');
    // Per-operation schema module: the function lazily imports only the zod schemas
    // it references (see hook 720 for why unused schemas then drop out of bundles).
    const fnBody = body.map(toFunctionBody);
    const schemaNames = [
      ...new Set(
        fnBody
          .join('\n')
          .match(/\b_schemas\.(z\w+)/g)
          ?.map((m) => m.slice(9)) ?? []
      ),
    ].sort();
    if (schemaNames.length) {
      opSchemaModules.set(o.opId, schemaNames);
      for (let i = 0; i < fnBody.length; i++) {
        fnBody[i] = fnBody[i].replace(
          'await rt._loadSchemas()',
          `await import('./zod/${o.opId}.gen')`
        );
      }
    }
    fns.push(...fnBody);
    fns.push('}');
    fns.push('');
  }

  // Standalone per-operation functions: the single implementation of every operation.
  // CamundaClient methods delegate here; `@camunda8/orchestration-cluster-api/fn`
  // exports them directly so bundlers keep only the operations a consumer imports.
  const supportSrc = support.join('\n');
  const exportedTypes = [...supportSrc.matchAll(/^export (?:type|interface) (\w+)/gm)].map(
    (m) => m[1]
  );
  const opsSrc = [
    '// @generated by hooks/post/300-generate-class-methods.ts - DO NOT EDIT DIRECTLY',
    '// One standalone function per operation. CamundaClient methods delegate to these.',
    "import { _bodyHasOptionalTenantIdVariant, _snapshotPayload, type CamundaCore, type OperationRuntime } from '../runtime/camundaCore';",
    "import { type CancelablePromise, toCancelable } from '../runtime/cancelable';",
    "import { type ConsistencyOptions, eventualPoll } from '../runtime/eventual';",
    "import type { OperationOptions } from '../runtime/retry';",
    "import * as Sdk from './sdk.gen';",
    '',
    supportSrc,
    'function _isVoidResponse(name: string): boolean {',
    '  return VOID_RESPONSES.has(name);',
    '}',
    '',
    ...fns,
  ].join('\n');
  // Gate: every schema access must go through the operation's own schema module.
  if (/_loadSchemas\(|_schemas\[/.test(fns.join('\n'))) {
    console.error(
      '[class-gen][FAIL] operations.gen.ts loads schemas other than via its per-operation module'
    );
    process.exit(1);
  }
  fs.rmSync(OP_SCHEMAS_DIR, { recursive: true, force: true });
  fs.mkdirSync(OP_SCHEMAS_DIR, { recursive: true });
  for (const [opId, names] of opSchemaModules) {
    fs.writeFileSync(
      path.join(OP_SCHEMAS_DIR, `${opId}.gen.ts`),
      [
        '// @generated by hooks/post/300-generate-class-methods.ts - DO NOT EDIT DIRECTLY',
        `// Zod schemas used by ${opId}, loaded lazily on first validation.`,
        `export { ${names.join(', ')} } from '../zod.gen';`,
        '',
      ].join('\n'),
      'utf8'
    );
  }
  // Gate: a body that still references `this` would silently break in a free function.
  if (/\bthis\b/.test(fns.join('\n').replace(/\/\*\*[\s\S]*?\*\//g, ''))) {
    console.error('[class-gen][FAIL] operations.gen.ts function body still references `this`');
    process.exit(1);
  }
  fs.writeFileSync(OPS_FILE, opsSrc, 'utf8');

  // The class module re-exports the public support types (unchanged public names) and
  // keeps its own VOID_RESPONSES for the private _isVoidResponse helper.
  const clientSupport = [
    '// Generated',
    `// Operations: ${ops.length}`,
    'type _RawReturn<F> = F extends (...a:any)=>Promise<infer R> ? R : never;',
    'type _DataOf<F> = Exclude<_RawReturn<F> extends { data: infer D } ? D : _RawReturn<F>, undefined>;',
    "import * as Ops from './operations.gen';",
    `import type { ${exportedTypes.join(', ')} } from './operations.gen';`,
    `export type { ${exportedTypes.join(', ')} } from './operations.gen';`,
    ...support.filter((l) => l.startsWith('const VOID_RESPONSES')),
  ].join('\n');

  const banner = '// @generated from CamundaClient.template.ts - DO NOT EDIT DIRECTLY\n';
  const withTypes = `${tpl.slice(0, tS + MARK_TYPES_START.length)}\n${clientSupport}\n${tpl.slice(tE)}`;
  const w2S = withTypes.indexOf(MARK_METHODS_START);
  const w2E = withTypes.indexOf(MARK_METHODS_END);
  let finalSrc =
    banner +
    withTypes.slice(0, w2S + MARK_METHODS_START.length) +
    '\n' +
    methods.join('\n') +
    '\n' +
    withTypes.slice(w2E);
  // Strip template-only @ts-ignore annotations (we keep them in template for DX, but don't ship them)
  finalSrc = finalSrc.replace(/\n[^\n]*@ts-ignore[^\n]*\n/g, () => '\n');
  // Strip any template hint comments (// TEMPLATE: ...)
  finalSrc = finalSrc.replace(/^\/\/ TEMPLATE:.*(?:\r?\n|$)/gm, '');
  fs.writeFileSync(CLASS_FILE, finalSrc, 'utf8');
  // Regression gate: forbid usage of private Zod internals '_def?.typeName'
  if (/_def\?\.typeName/.test(finalSrc)) {
    console.error(
      '[class-gen][FAIL] Detected forbidden pattern _def?.typeName in generated output.'
    );
    process.exit(1);
  }
  console.log(`[class-gen] Wrote Camunda.ts with ${ops.length} methods`);
}

function sanitize(id: string): string {
  return id.replace(/XML/g, 'Xml');
}
function forwardJsDoc(op: any, docs: Record<string, string>): string {
  const base = docs[op.opId];
  if (base) {
    const inj: string[] = [];
    inj.push(' *');
    inj.push(` * @operationId ${op.originalOpId}`);
    if (op.tags?.length) inj.push(` * @tags ${op.tags.join(', ')}`);
    return base.replace(/\*\/$/, `${inj.join('\n')}\n */`);
  }
  return buildJsDoc(op);
}
function buildJsDoc(op: {
  summary?: string;
  description?: string;
  originalOpId: string;
  tags?: string[];
}) {
  const parts: string[] = [];
  if (op.summary) parts.push(op.summary);
  if (op.description) parts.push(...String(op.description).split(/\r?\n/));
  parts.push(`@operationId ${op.originalOpId}`);
  if (op.tags?.length) parts.push(`@tags ${op.tags.join(', ')}`);
  return `/**\n${parts.map((l) => ` * ${l.replace(/\*/g, '')}`).join('\n')}\n */`;
}
function indent(s: string, d: number) {
  const pad = ' '.repeat(d);
  return s
    .split('\n')
    .map((l) => pad + l)
    .join('\n');
}

// Run only when executed directly (tsx hooks/post/300-generate-class-methods.ts),
// not when imported by the test suite — tests call tenantInjectionFromMetadata()
// in-process against synthetic metadata fixtures.
const invokedDirectly =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  try {
    await main();
  } catch (e) {
    console.error('[class-gen] error', e);
    process.exitCode = 1;
  }
}
