import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';

// Issue #862: operations whose request body declares a content type but no schema
// (e.g. cancel/resume/suspendBatchOperation) must not send `{}` built from the leftover
// path-param destructuring. Like the other Camunda SDKs, they send no body.
// Scope: every such operation in the bundled spec, not just the reported ones.

const spec = JSON.parse(
  fs.readFileSync(path.join(__dirname, '../external-spec/bundled/rest-api.bundle.json'), 'utf8')
);

const schemalessOps: Array<{ opId: string; pathParams: string[] }> = [];
for (const item of Object.values<any>(spec.paths)) {
  for (const op of Object.values<any>(item)) {
    const content = op?.requestBody?.content;
    if (!content) continue;
    const noSchema = Object.values<any>(content).every((c) => !c?.schema);
    if (!noSchema) continue;
    const pathParams = (op.parameters || [])
      .filter((p: any) => p.in === 'path')
      .map((p: any) => p.name);
    schemalessOps.push({ opId: op.operationId, pathParams });
  }
}

describe('schemaless request bodies send no body (#862)', () => {
  it('finds schemaless-body operations in the spec', () => {
    expect(schemalessOps.length).toBeGreaterThan(0);
  });

  for (const { opId, pathParams } of schemalessOps) {
    it(`${opId} sends no request body`, async () => {
      const bodies: Array<string | null> = [];
      const fetchMock = vi.fn(async (req: Request) => {
        bodies.push(req.body === null ? null : await req.text());
        return new Response(null, { status: 204 });
      });
      const client = createCamundaClient({
        config: { CAMUNDA_AUTH_STRATEGY: 'NONE' } as any,
        fetch: fetchMock as any,
      });
      const input = Object.fromEntries(pathParams.map((p) => [p, '2251799813685249']));
      await (client as any)[opId](input);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect([null, '']).toContain(bodies[0]);
    });
  }
});
