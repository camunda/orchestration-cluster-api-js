import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CamundaClient } from '../src/gen/CamundaClient';
import { buildOperationPath, type OperationId, operations } from '../src/operations';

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
});

// Compile-time: every operation key is a CamundaClient method name.
const _keysAreMethods: keyof CamundaClient = '' as OperationId;
void _keysAreMethods;
