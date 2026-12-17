/**
 * Platform seam (issue #537).
 *
 * Runtime code never imports `node:*` modules directly. It imports `node` from
 * the `#platform` subpath import instead, which package.json resolves per
 * runtime:
 *   - `browser` condition → `platform/browser` (`node` is `undefined`)
 *   - everything else    → `platform/node`    (real Node built-ins)
 *
 * Node consumers therefore get exactly the built-ins they always had; browser
 * bundlers never see a `node:*` specifier. Callers must treat `node` as
 * optional and degrade (or throw a clear error) when it is `undefined`.
 */
export interface NodeBuiltins {
  fs: typeof import('node:fs');
  fsPromises: typeof import('node:fs/promises');
  path: typeof import('node:path');
  os: typeof import('node:os');
  https: typeof import('node:https');
  url: typeof import('node:url');
  crypto: typeof import('node:crypto');
  /**
   * Builds the client's single undici dispatcher (issue #1037): an explicit connection pool
   * (keep-alive timeout, connections per origin) plus, when configured, TLS options (client
   * cert/key, CA, passphrase). Node's global `fetch` is undici-based and ignores `agent`; it
   * only applies these settings passed as `init.dispatcher` (issue #836).
   */
  createDispatcher(
    tls: { cert?: string; key?: string; ca?: string; passphrase?: string } | undefined,
    pool: { keepAliveTimeoutMs: number; connections: number | null }
  ): object;
  /**
   * Builds an undici dispatcher carrying only TLS options, with undici's default pool.
   * @deprecated The SDK uses {@link NodeBuiltins.createDispatcher} (issue #1037).
   */
  createTlsDispatcher(tls: {
    cert?: string;
    key?: string;
    ca?: string;
    passphrase?: string;
  }): object;
  /** Loaded lazily: only the threaded job worker pool needs it. */
  loadWorkerThreads(): Promise<typeof import('node:worker_threads')>;
}
