// TODO: temporary shim for an upstream openapi-ts multipart serialization
// defect (https://github.com/hey-api/hey-api/issues/4523). Remove together with
// hooks/post/180-multipart-json-parts.ts when upstream ships the fix.
/**
 * Multipart/form-data body serializer that honours the OpenAPI `encoding`
 * of JSON parts (camunda/orchestration-cluster-api-js#818).
 *
 * The generic `formDataBodySerializer` emitted by @hey-api/openapi-ts appends
 * an object as a plain string part (no Content-Type, so servers treat it as
 * `application/octet-stream`) and splits arrays into one part per item. The
 * Camunda REST API binds JSON parts (`metadata`, `metadataList`) with
 * `@RequestPart`, which requires a single part typed `application/json`.
 *
 * Fields listed in `jsonParts` are sent as ONE part holding the JSON encoding
 * of the whole value (arrays included), typed `application/json`. All other
 * fields keep the generic behaviour (strings/Blobs as-is, arrays split).
 * The list is derived from the spec by hooks/post/180-multipart-json-parts.ts.
 */
const appendPlain = (data: FormData, key: string, value: unknown): void => {
  if (typeof value === 'string' || value instanceof Blob) {
    data.append(key, value);
  } else if (value instanceof Date) {
    data.append(key, value.toISOString());
  } else {
    data.append(key, JSON.stringify(value));
  }
};

export function createMultipartBodySerializer(jsonParts: readonly string[]): {
  bodySerializer: (body: unknown) => FormData;
} {
  const json = new Set(jsonParts);
  return {
    bodySerializer: (body: unknown): FormData => {
      const data = new FormData();
      for (const [key, value] of Object.entries((body ?? {}) as Record<string, unknown>)) {
        if (value === undefined || value === null) continue;
        if (json.has(key) && !(value instanceof Blob)) {
          const text =
            typeof value === 'string'
              ? value
              : JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
          data.append(key, new Blob([text], { type: 'application/json' }));
        } else if (Array.isArray(value)) {
          for (const v of value) appendPlain(data, key, v);
        } else {
          appendPlain(data, key, value);
        }
      }
      return data;
    },
  };
}
