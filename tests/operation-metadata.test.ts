import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CamundaClient } from '../src/gen/CamundaClient';
import {
  buildOperationPath,
  buildOperationUrl,
  type OperationId,
  operations,
} from '../src/operations';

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
});

// Compile-time: every operation key is a CamundaClient method name.
const _keysAreMethods: keyof CamundaClient = '' as OperationId;
void _keysAreMethods;
