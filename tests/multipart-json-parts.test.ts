// Regression guard for camunda/orchestration-cluster-api-js#818: every JSON
// part of every multipart operation in the spec must be sent as ONE part typed
// application/json (not an untyped string part, not split per array item).
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { collectMultipartJsonParts } from '../hooks/post/180-multipart-json-parts';
import { createClient } from '../src/gen/client';
import * as Sdk from '../src/gen/sdk.gen';

const spec = JSON.parse(
  fs.readFileSync(path.join(__dirname, '../external-spec/bundled/rest-api.bundle.json'), 'utf8')
);
const jsonParts = collectMultipartJsonParts(spec);

async function captureForm(opId: string, body: Record<string, unknown>): Promise<FormData> {
  let captured: FormData | undefined;
  const client = createClient({
    baseUrl: 'http://localhost:1/v2',
    fetch: (async (req: Request) => {
      captured = await req.formData();
      return new Response('{}', { status: 201, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch,
  });
  await (Sdk as any)[opId]({ client, body, path: {}, throwOnError: true });
  if (!captured) throw new Error('no request captured');
  return captured;
}

describe('multipart JSON parts (#818)', () => {
  it('finds the document upload JSON parts in the spec', () => {
    expect(jsonParts.get('createDocument')).toEqual(['metadata']);
    expect(jsonParts.get('createDocuments')).toEqual(['metadataList']);
  });

  for (const [opId, parts] of jsonParts) {
    it(`${opId} sends ${parts.join(', ')} as single application/json parts`, async () => {
      const body: Record<string, unknown> = {
        file: new Blob(['x'], { type: 'text/plain' }),
        files: [new Blob(['a']), new Blob(['b'])],
      };
      const values: Record<string, unknown> = {};
      for (const p of parts) {
        values[p] = [{ fileName: 'one.txt' }, { fileName: 'two.txt' }];
        body[p] = values[p];
      }
      const form = await captureForm(opId, body);
      for (const p of parts) {
        const all = form.getAll(p);
        expect(all).toHaveLength(1);
        const part = all[0] as Blob;
        expect(typeof part).not.toBe('string');
        expect(part.type).toBe('application/json');
        expect(JSON.parse(await part.text())).toEqual(values[p]);
      }
    });
  }

  it('createDocument sends an object metadata as application/json', async () => {
    const form = await captureForm('createDocument', {
      file: new Blob(['Hello'], { type: 'text/plain' }),
      metadata: { fileName: 'hello.txt' },
    });
    const part = form.get('metadata') as Blob;
    expect(part.type).toBe('application/json');
    expect(JSON.parse(await part.text())).toEqual({ fileName: 'hello.txt' });
    expect(form.getAll('file')).toHaveLength(1);
  });
});
