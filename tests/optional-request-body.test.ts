import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CamundaClient, MappingRuleId } from '../src';

// Issue #393: every operation whose spec declares `requestBody.required !== true`
// must let callers omit the body, in both CamundaClient and the facade.
// Operations with a required body must keep a required input parameter.

const root = path.resolve(__dirname, '..');
const spec = JSON.parse(
  fs.readFileSync(path.join(root, 'external-spec/bundled/rest-api.bundle.json'), 'utf8')
);
const metadata = JSON.parse(
  fs.readFileSync(path.join(root, 'external-spec/bundled/spec-metadata.json'), 'utf8')
);
const client = fs.readFileSync(path.join(root, 'src/gen/CamundaClient.ts'), 'utf8');
const facade = fs.readFileSync(path.join(root, 'src/facade/operations.gen.ts'), 'utf8');

const sanitize = (id: string) => id.replace(/[^A-Za-z0-9_]/g, '_');

interface Op {
  opId: string;
  bodyRequired: boolean;
  otherRequiredInputs: boolean;
  bodyOnly: boolean;
}
const ops: Op[] = [];
for (const item of Object.values<any>(spec.paths)) {
  for (const op of Object.values<any>(item)) {
    if (!op?.operationId || !op.requestBody) continue;
    const meta = metadata.operations.find((m: any) => m.operationId === op.operationId);
    if (!meta) continue;
    ops.push({
      opId: sanitize(op.operationId),
      bodyRequired: op.requestBody.required === true,
      otherRequiredInputs:
        (meta.pathParams || []).length > 0 || (meta.queryParams || []).some((q: any) => q.required),
      bodyOnly: !!meta.bodyOnly,
    });
  }
}

/** First parameter of a signature line: `name?:` / `name:` plus whether `| undefined` is allowed. */
function firstParam(line: string): { optional: boolean } {
  const params = line.slice(line.indexOf('(') + 1);
  const m = params.match(/^(\w+)(\??):\s*([^,)]*)/);
  if (!m) throw new Error(`cannot parse: ${line}`);
  return { optional: m[2] === '?' || /\|\s*undefined\s*$/.test(m[3].trim()) };
}

// Compile-time cases (tests/ is type-checked by `npm run typecheck`): the body may be
// omitted while required path inputs are supplied, a partial body is rejected, and an
// omitted pagination body is accepted.
function _compileTimeCases(c: CamundaClient, id: MappingRuleId) {
  c.updateMappingRule({ mappingRuleId: id });
  c.updateMappingRule({ mappingRuleId: id, claimName: 'a', claimValue: 'b', name: 'n' });
  // @ts-expect-error a partial body is not a valid body
  c.updateMappingRule({ mappingRuleId: id, claimName: 'a' });
  // @ts-expect-error required path input still required
  c.updateMappingRule({});
  void c.searchUsers.paginate(undefined).toArray();
}

describe('optional request bodies (issue #393)', () => {
  it('finds operations with optional and required bodies', () => {
    expect(ops.some((o) => o.bodyRequired)).toBe(true);
    expect(ops.some((o) => !o.bodyRequired)).toBe(true);
  });

  it('CamundaClient input is optional exactly when the body is optional and nothing else is required', () => {
    const violations: string[] = [];
    for (const o of ops) {
      const re = new RegExp(`^  ${o.opId}\\(input\\??:.*;$`, 'm');
      const line = client.match(re)?.[0];
      if (!line) {
        violations.push(`${o.opId}: public signature not found`);
        continue;
      }
      const expected = !o.bodyRequired && !o.otherRequiredInputs;
      if (firstParam(line.trim()).optional !== expected)
        violations.push(`${o.opId}: input optional should be ${expected}`);
    }
    expect(violations).toEqual([]);
  });

  it('flattened inputs let optional body fields be omitted when path/query inputs are required', () => {
    // Class-wide check on the generated Input type for every optional-body op that also
    // has other inputs: the body piece must be "full body or none of it".
    const ops2 = fs.readFileSync(path.join(root, 'src/gen/operations.gen.ts'), 'utf8');
    const violations: string[] = [];
    for (const o of ops.filter((x) => !x.bodyRequired && x.otherRequiredInputs)) {
      const line = ops2.match(new RegExp(`^export type ${o.opId}Input = .*$`, 'm'))?.[0];
      if (!line) violations.push(`${o.opId}: Input type not found`);
      else if (!line.includes(`(${o.opId}Body | { [K in keyof ${o.opId}Body]?: never })`))
        violations.push(`${o.opId}: body fields must be omittable`);
    }
    expect(violations).toEqual([]);
  });

  it('treats a flattened body whose fields are all undefined as no body (runtime)', async () => {
    // Class check: every leftover-body presence test must ignore explicit `undefined`
    // fields, otherwise `{ id, a: undefined }` sends `{}` or fails strict validation.
    const gen = fs.readFileSync(path.join(root, 'src/gen/operations.gen.ts'), 'utf8');
    expect(gen).not.toMatch(/Object\.keys\(_body\)\.length/);
    const { createCamundaClient } = await import('../src');
    const bodies: (string | null)[] = [];
    const camunda = createCamundaClient({
      config: { CAMUNDA_REST_ADDRESS: 'http://localhost:8080', CAMUNDA_AUTH_STRATEGY: 'NONE' },
      fetch: (async (input: any, init?: any) => {
        const req = input instanceof Request ? input : new Request(input, init);
        bodies.push(req.body ? await req.text() : null);
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
      }) as typeof fetch,
    });
    await camunda
      .updateMappingRule({
        mappingRuleId: 'm1' as MappingRuleId,
        claimName: undefined,
        claimValue: undefined,
        name: undefined,
      } as any)
      .catch(() => {});
    expect(bodies.length).toBe(1);
    expect(bodies[0] === null || bodies[0] === '').toBe(true);
  });

  it('facade body-only wrappers accept an omitted body exactly when the spec allows it', () => {
    const violations: string[] = [];
    for (const o of ops.filter((x) => x.bodyOnly)) {
      const line = facade.match(new RegExp(`^export function ${o.opId}\\(.*$`, 'm'))?.[0];
      if (!line) {
        violations.push(`${o.opId}: facade function not found`);
        continue;
      }
      if (firstParam(line).optional !== !o.bodyRequired)
        violations.push(`${o.opId}: body optional should be ${!o.bodyRequired}`);
    }
    expect(violations).toEqual([]);
  });
});
