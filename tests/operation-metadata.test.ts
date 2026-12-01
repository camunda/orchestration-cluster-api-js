import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CamundaClient } from '../src/gen/CamundaClient';
import { createQuerySerializer } from '../src/gen/client/utils.gen';
import type * as Sdk from '../src/gen/sdk.gen';
import {
  buildOperationPath,
  buildOperationRequest,
  buildOperationUrl,
  type OperationId,
  operations,
} from '../src/operations';
import type { OperationOptions } from '../src/runtime/retry';

const metadata = JSON.parse(
  fs.readFileSync(path.join(__dirname, '../external-spec/bundled/spec-metadata.json'), 'utf8')
);

describe('operation metadata map (./operations)', () => {
  it('has exactly one entry per spec operation, matching method/path/params', () => {
    const specOps: any[] = metadata.operations;
    const key = (id: string) => id.replace(/XML/g, 'Xml');
    expect(Object.keys(operations).sort()).toEqual(specOps.map((o) => key(o.operationId)).sort());
    for (const o of specOps) {
      const m = operations[key(o.operationId) as OperationId];
      expect(m.operationId).toBe(o.operationId);
      expect(m.method).toBe(o.method.toUpperCase());
      expect(m.path).toBe(o.path);
      expect(m.path.startsWith('/v2')).toBe(false);
      expect([...m.pathParams].sort()).toEqual([...o.pathParams].sort());
      expect([...m.queryParams].sort()).toEqual(
        (o.queryParams ?? []).map((q: any) => q.name).sort()
      );
      expect(m.requestBodyContentTypes).toEqual(o.requestBodyContentTypes ?? []);
    }
  });

  it('every operationId is a CamundaClient method', () => {
    for (const id of Object.keys(operations)) {
      expect(typeof (CamundaClient.prototype as any)[id], id).toBe('function');
    }
  });

  it('assignment endpoints are PUT and createDeployment is multipart', () => {
    expect(operations.assignRoleToUser.method).toBe('PUT');
    expect(operations.createDeployment.requestBodyContentTypes).toContain('multipart/form-data');
  });

  it('buildOperationPath substitutes every path param for every operation', () => {
    for (const [id, m] of Object.entries(operations)) {
      const params = Object.fromEntries(m.pathParams.map((p) => [p, `v-${p}`]));
      const built = buildOperationPath(id as OperationId, params as never);
      expect(built, id).not.toMatch(/[{}]/);
      for (const p of m.pathParams) expect(built).toContain(`v-${p}`);
    }
  });

  it('buildOperationPath URI-encodes values and rejects missing params', () => {
    expect(buildOperationPath('assignRoleToUser', { roleId: 'a b', username: 'x/y' })).toBe(
      '/roles/a%20b/users/x%2Fy'
    );
    expect(() => buildOperationPath('assignRoleToUser', { roleId: 'a' } as never)).toThrow(
      /username/
    );
  });

  it('every operation server matches its effective spec servers (path/operation-level)', () => {
    const spec = JSON.parse(
      fs.readFileSync(path.join(__dirname, '../external-spec/bundled/rest-api.bundle.json'), 'utf8')
    );
    const top = JSON.stringify((spec.servers ?? []).map((s: any) => s.url).sort());
    const expected: Record<string, string> = {};
    for (const item of Object.values<any>(spec.paths)) {
      for (const op of Object.values<any>(item)) {
        if (!op || typeof op.operationId !== 'string') continue;
        const eff = op.servers ?? item.servers;
        const differs = eff && JSON.stringify(eff.map((s: any) => s.url).sort()) !== top;
        expected[op.operationId.replace(/XML/g, 'Xml')] = differs ? 'root' : 'rest';
      }
    }
    const actual = Object.fromEntries(Object.entries(operations).map(([k, v]) => [k, v.server]));
    expect(actual).toEqual(expected);
    expect(Object.values(actual)).toContain('root');
  });

  it('buildOperationUrl resolves the server like the client (incl. exact-address mode)', () => {
    expect(buildOperationUrl('getTopology', {}, 'http://cluster:8080/v2')).toBe(
      'http://cluster:8080/v2/topology'
    );
    const rootOp = (Object.keys(operations) as OperationId[]).find(
      (k) => operations[k].server === 'root' && operations[k].pathParams.length === 0
    ) as OperationId;
    const p = operations[rootOp].path;
    expect(buildOperationUrl(rootOp, {} as never, 'http://cluster:8080/v2/')).toBe(
      `http://cluster:8080${p}`
    );
    expect(
      buildOperationUrl(rootOp, {} as never, 'https://gw.example/api/v2', {
        restAddressExact: true,
      })
    ).toBe(`https://gw.example/api/v2${p}`);
  });

  it('buildOperationUrl joins the base verbatim like the client (trailing slash preserved)', () => {
    // The client joins baseUrl + path without trimming (src/gen/core/utils.gen.ts),
    // and configuration keeps a trailing slash on a non-exact `/v2/` address.
    for (const base of ['http://cluster:8080/v2/', 'http://cluster:8080/v2']) {
      for (const op of Object.keys(operations) as OperationId[]) {
        const meta = operations[op];
        if (meta.server === 'root' || meta.pathParams.length > 0) continue;
        expect(buildOperationUrl(op, {} as never, base)).toBe(base + meta.path);
      }
    }
    expect(
      buildOperationUrl('getTopology', {}, 'https://gw.example/api/', { restAddressExact: true })
    ).toBe('https://gw.example/api//topology');
  });
  it('queryParams match the spec `in: query` parameters of every operation', () => {
    const spec = JSON.parse(
      fs.readFileSync(path.join(__dirname, '../external-spec/bundled/rest-api.bundle.json'), 'utf8')
    );
    const resolve = (p: any): any => {
      while (p && typeof p.$ref === 'string') {
        p = p.$ref
          .replace(/^#\//, '')
          .split('/')
          .map((s: string) => s.replace(/~1/g, '/').replace(/~0/g, '~'))
          .reduce((n: any, k: string) => n?.[k], spec);
      }
      return p;
    };
    const expected: Record<string, string[]> = {};
    for (const item of Object.values<any>(spec.paths)) {
      for (const [verb, op] of Object.entries<any>(item)) {
        if (!op || typeof op.operationId !== 'string' || verb === 'parameters') continue;
        const params = [...(item.parameters ?? []), ...(op.parameters ?? [])].map(resolve);
        expected[op.operationId.replace(/XML/g, 'Xml')] = params
          .filter((p) => p?.in === 'query')
          .map((p) => p.name)
          .sort();
      }
    }
    const actual = Object.fromEntries(
      Object.entries(operations).map(([k, v]) => [k, [...v.queryParams].sort()])
    );
    expect(actual).toEqual(expected);
    expect(operations.searchVariables.queryParams).toEqual(['truncateValues']);
  });

  it('buildOperationRequest splits input into path, query and body for every operation', () => {
    for (const [id, m] of Object.entries(operations)) {
      const input: Record<string, unknown> = { bodyField: 1 };
      for (const p of m.pathParams) input[p] = `p-${p}`;
      for (const q of m.queryParams) input[q] = `q-${q}`;
      const req = buildOperationRequest(id as OperationId, input, 'http://h/v2');
      expect(req.method, id).toBe(m.method);
      const url = new URL(req.url);
      for (const p of m.pathParams) expect(url.pathname, id).toContain(`p-${p}`);
      expect([...url.searchParams.keys()].sort(), id).toEqual([...m.queryParams].sort());
      for (const q of m.queryParams) expect(url.searchParams.get(q), id).toBe(`q-${q}`);
      if (m.requestBodyContentTypes.length) expect(req.body, id).toEqual({ bodyField: 1 });
      else expect(req.body, id).toBeUndefined();
      // Omitted input: body-only operations send no payload, like the client.
      if (m.pathParams.length === 0 && m.queryParams.length === 0) {
        expect(
          buildOperationRequest(id as OperationId, undefined, 'http://h/v2').body,
          id
        ).toBeUndefined();
      }
    }
  });

  it('buildOperationRequest omits unset query params and serialises like the client', () => {
    expect(
      buildOperationRequest(
        'searchVariables',
        { truncateValues: false, filter: { name: 'x' } },
        'http://h:8080/v2'
      )
    ).toEqual({
      method: 'POST',
      url: 'http://h:8080/v2/variables/search?truncateValues=false',
      body: { filter: { name: 'x' } },
    });
    expect(buildOperationRequest('searchVariables', {}, 'http://h:8080/v2').url).toBe(
      'http://h:8080/v2/variables/search'
    );
    expect(() => buildOperationRequest('assignRoleToUser', { roleId: 'a' }, 'http://h/v2')).toThrow(
      /username/
    );
  });
});

describe('buildOperationRequest query serialisation', () => {
  it('matches the client default query serialiser', () => {
    const client = createQuerySerializer({
      allowReserved: false,
      array: { explode: true, style: 'form' },
      object: { explode: true, style: 'deepObject' },
    });
    // Query values a consumer may pass: primitives, reserved chars, arrays, objects.
    const values: unknown[] = [1, 'x y&z/?', true, false, ['a b', 2], { k: 'v/w', n: 3 }];
    for (const v of values) {
      const { url } = buildOperationRequest(
        'searchVariables',
        { truncateValues: v },
        'http://h/v2'
      );
      const expected = client({ truncateValues: v });
      expect(url, JSON.stringify(v)).toBe(`http://h/v2/variables/search?${expected}`);
    }
  });
});

// Compile-time: every operation key is a CamundaClient method name.
const _keysAreMethods: keyof CamundaClient = '' as OperationId;
void _keysAreMethods;

// Compile-time: for every operation, the flattened CamundaClient input is exactly
// pathParams ∪ queryParams ∪ the generated request body fields.
type _KeysOf<T> = T extends unknown ? keyof T & string : never;
type _Input<Op extends OperationId> = NonNullable<Parameters<CamundaClient[Op]>[0]>;
type _SdkFn<Op extends OperationId> = (typeof Sdk)[(typeof operations)[Op]['operationId'] &
  keyof typeof Sdk];
type _Body<Op extends OperationId> =
  NonNullable<Parameters<_SdkFn<Op>>[0]> extends { body?: infer B } ? NonNullable<B> : never;
type _Params<Op extends OperationId> =
  | (typeof operations)[Op]['pathParams'][number]
  | (typeof operations)[Op]['queryParams'][number];
// Input-free operations (from the client signature, not the metadata) take only
// OperationOptions as their first argument: their input key set is empty.
type _InputKeys<Op extends OperationId> = [_Input<Op>] extends [OperationOptions]
  ? [OperationOptions] extends [_Input<Op>]
    ? never
    : _KeysOf<_Input<Op>>
  : _KeysOf<_Input<Op>>;
type _Expected<Op extends OperationId> = _Params<Op> | _KeysOf<_Body<Op>>;
// Compare the complete input key set with path ∪ query ∪ body in both directions.
type _ParamMismatch = {
  [Op in OperationId]: [_InputKeys<Op>] extends [_Expected<Op>]
    ? [_Expected<Op>] extends [_InputKeys<Op>]
      ? never
      : Op
    : Op;
}[OperationId];
// Fails to compile, naming the offending operations, if any input disagrees.
const _noParamMismatch: Record<_ParamMismatch, 0> = {};
void _noParamMismatch;
