import fs from 'node:fs';
import path from 'node:path';

// Send JSON parts of multipart operations as one `application/json` part
// (camunda/orchestration-cluster-api-js#818).
//
// openapi-ts wires every multipart operation to `formDataBodySerializer`,
// which sends objects as untyped string parts and splits arrays into one part
// per item. For each multipart operation in the bundled spec we collect the
// JSON parts — properties whose `encoding.contentType` is application/json, or
// whose schema is an object / an array of non-binary items — and replace the
// operation's serializer with `createMultipartBodySerializer([...parts])`.
//
// TODO: temporary shim for an upstream openapi-ts defect
// (https://github.com/hey-api/hey-api/issues/4523). Remove this hook and
// src/runtime/multipartBodySerializer.ts when upstream ships the fix.

const root = process.cwd();
const specPath = path.join(root, 'external-spec/bundled/rest-api.bundle.json');
const sdkPath = path.join(root, 'src/gen/sdk.gen.ts');

type Json = any;

export function resolveRef(spec: Json, node: Json): Json {
  let n = node;
  const seen = new Set<string>();
  while (n && typeof n.$ref === 'string' && n.$ref.startsWith('#/') && !seen.has(n.$ref)) {
    seen.add(n.$ref);
    n = n.$ref
      .slice(2)
      .split('/')
      .map((s: string) => decodeURIComponent(s).replace(/~1/g, '/').replace(/~0/g, '~'))
      .reduce((acc: Json, k: string) => acc?.[k], spec);
  }
  return n;
}

function isBinary(spec: Json, schema: Json): boolean {
  const s = resolveRef(spec, schema);
  return !!s && s.type === 'string' && (s.format === 'binary' || s.format === 'byte');
}

function isJsonSchema(spec: Json, schema: Json): boolean {
  const s = resolveRef(spec, schema);
  if (!s) return false;
  if (s.type === 'object' || s.properties || s.allOf || s.oneOf || s.anyOf) return true;
  if (s.type === 'array') return !isBinary(spec, s.items);
  return false;
}

/** operationId → JSON part names, for every multipart operation that has any. */
export function collectMultipartJsonParts(spec: Json): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const item of Object.values<Json>(spec.paths ?? {})) {
    for (const op of Object.values<Json>(item ?? {})) {
      const mt = op?.requestBody?.content?.['multipart/form-data'];
      if (!mt || !op.operationId) continue;
      const schema = resolveRef(spec, mt.schema) ?? {};
      const parts: string[] = [];
      for (const [name, prop] of Object.entries<Json>(schema.properties ?? {})) {
        const ct: string | undefined = mt.encoding?.[name]?.contentType;
        const declaredJson = typeof ct === 'string' && /application\/(.+\+)?json/.test(ct);
        if (declaredJson || isJsonSchema(spec, prop)) parts.push(name);
      }
      if (parts.length) out.set(op.operationId, parts.sort());
    }
  }
  return out;
}

export function patchSdk(src: string, parts: Map<string, string[]>): string {
  let out = src;
  for (const [opId, names] of parts) {
    const re = new RegExp(
      `(export const ${opId} = [^\\n]*\\n\\s*)\\.\\.\\.formDataBodySerializer,`
    );
    if (!re.test(out)) {
      if (out.includes(`createMultipartBodySerializer(${JSON.stringify(names)})`)) continue;
      throw new Error(`[180-multipart-json-parts] could not find serializer for ${opId}`);
    }
    out = out.replace(re, `$1...createMultipartBodySerializer(${JSON.stringify(names)}),`);
  }
  const imp =
    "import { createMultipartBodySerializer } from '../runtime/multipartBodySerializer';\n";
  if (parts.size && !out.includes(imp)) {
    const idx = out.indexOf('import ');
    out = out.slice(0, idx) + imp + out.slice(idx);
  }
  return out;
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]).includes('180-multipart-json-parts');
if (isMain) {
  const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'));
  const parts = collectMultipartJsonParts(spec);
  const src = fs.readFileSync(sdkPath, 'utf8');
  const next = patchSdk(src, parts);
  if (next !== src) fs.writeFileSync(sdkPath, next);
  console.log(
    `[180-multipart-json-parts] ${[...parts].map(([k, v]) => `${k}(${v.join(',')})`).join(' ') || 'none'}`
  );
}
