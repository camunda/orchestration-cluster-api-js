/**
 * Format-agnostic `require` for loading Node built-ins and Node-only dependencies.
 *
 * The CJS bundle has a real `require`; the ESM bundle (`dist/index.js`) does not, and the
 * bundler's `__require` shim throws there. Falling back to `module.createRequire` (obtained via
 * `process.getBuiltinModule`, Node >= 22.3) keeps Node-only features such as the mTLS dispatcher
 * and token disk cache working for ESM consumers. Returns undefined outside Node (browser).
 * @internal
 */
export function nodeRequire(): NodeJS.Require | undefined {
  if (typeof process === "undefined" || !process.versions?.node)
    return undefined;
  // Prefer createRequire anchored at this module when running as ESM: bundlers replace a bare
  // `require` with a shim that is a function but throws, so `typeof require` cannot be trusted.
  const metaUrl =
    typeof import.meta !== "undefined" ? import.meta.url : undefined;
  const getBuiltin = (
    process as unknown as { getBuiltinModule?: (id: string) => unknown }
  ).getBuiltinModule;
  if (metaUrl && typeof getBuiltin === "function") {
    const mod = getBuiltin("node:module") as
      typeof import("node:module") | undefined;
    if (mod?.createRequire) return mod.createRequire(metaUrl);
  }
  return typeof require === "function" ? require : undefined;
}

/** Loads a Node module via {@link nodeRequire}; throws when unavailable. @internal */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function requireNode(id: string): any {
  const req = nodeRequire();
  if (!req) throw new Error(`Cannot load ${id}: Node require is unavailable`);
  return req(id);
}
