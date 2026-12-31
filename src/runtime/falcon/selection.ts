// Worker transport selection (REST or Falcon), once per client.
//
// Small and eager by design: the Falcon transport itself is reached only via the
// dynamic `import('./transport')` below, so a REST-only consumer never loads it.

import { discardResponseBody, getMtlsMaterial, type MtlsMaterial } from '../auth';
import { type Clock, liveClock } from '../clock';
import { liveRandom, type RandomSource } from '../random';
import { isSecretLike, secretDigest } from '../secret';
import type { CamundaConfig } from '../unifiedConfiguration';
import type { FalconTransport } from './transport';

/**
 * Job-worker transport mode (`CAMUNDA_WORKER_TRANSPORT`).
 *
 * @experimental Falcon (Nano) is experimental and for internal testing only. It may change or be removed in any release, without notice.
 */
export type WorkerTransportMode = 'auto' | 'rest' | 'falcon';

/**
 * The transport a job worker actually uses; `'pending'` until selection has completed.
 *
 * @experimental Falcon (Nano) is experimental and for internal testing only. It may change or be removed in any release, without notice.
 */
export type WorkerTransportKind = 'pending' | 'rest' | 'falcon';

export interface FalconWorkerTransportSelection {
  kind: 'falcon';
  transport: FalconTransport;
  module: typeof import('./transport');
  /** The REST address this socket was selected for. */
  restAddress: string;
  /**
   * Whether the server advertises leased activation over Falcon (`subscribe.withLease`, and a
   * `jobLeaseToken` on the job-command frames). Resolved from the `/v2/topology` probe (made on
   * first call under `CAMUNDA_WORKER_TRANSPORT=falcon`, which skips the probe otherwise) and
   * memoized; false when the server cannot be shown to support it.
   */
  leaseSupport: () => Promise<boolean>;
}

export type WorkerTransportSelection =
  | {
      kind: 'rest';
      /**
       * `auto` only: set when Falcon was advertised but the connect/handshake failed. The
       * selection keeps re-probing Falcon in the background with backoff; this resolves with
       * the Falcon selection once it connects, or `null` if the re-probe is abandoned
       * (shutdown or reconfiguration). Workers on REST then move to Falcon.
       */
      upgrade?: Promise<FalconWorkerTransportSelection | null>;
    }
  | FalconWorkerTransportSelection;

/** Engine information a Nano gateway advertises on `GET /v2/topology`. */
export interface NanoInfo {
  engine: string;
  version?: string;
  falconPath: string;
}

/** The client surface selection needs (kept structural to avoid a dependency on the generated client). */
export interface FalconSelectionClient {
  getConfig(): {
    restAddress: string;
    restAddressExact?: boolean;
    /** Auth/OAuth settings; configure() replaces these objects, which invalidates the selection. */
    auth?: object;
    oauth?: object;
    /** OAuth token audience: the socket's token is minted for it, so a change needs a new socket. */
    tokenAudience?: string;
    falcon?: { transport: WorkerTransportMode; connectTimeoutMs?: number };
    /**
     * Custom TLS (mTLS / private CA). On Node the Falcon socket carries it through the `ws`
     * package, using the same resolved material as REST; without `ws` (or in a browser) Falcon
     * is not used.
     */
    mtls?: object;
  };
  getAuthHeaders(): Promise<Record<string, string>>;
  /** The client's injected clock / random source (forwarded to the transport). */
  readonly clock?: Clock;
  readonly random?: RandomSource;
  logger(): { scope(name: string): { warn(...a: any[]): void; info(...a: any[]): void } };
}

interface Entry {
  /** Transport mode + address the selection was made for; a configure() change invalidates it. */
  key: string;
  selection: Promise<WorkerTransportSelection>;
  transport?: FalconTransport;
  /** Set by shutdown: a selection still in flight must not open a socket afterwards. */
  closed?: boolean;
  /** Set when a reconfiguration superseded this selection: stop retrying connects. */
  retired?: boolean;
  /** Aborts a connect-retry backoff sleep on shutdown / supersession. */
  abort: AbortController;
}

/** Falcon path used by `CAMUNDA_WORKER_TRANSPORT=falcon` (auto uses the advertised path). */
const DEFAULT_FALCON_PATH = '/falcon';
/**
 * Default bound on one Falcon connect + handshake attempt (`CAMUNDA_FALCON_CONNECT_TIMEOUT_MS`).
 * A blackholed upgrade fails the attempt instead of hanging; a slow `welcome` from a busy
 * gateway is retried with backoff rather than treated as "Falcon is blocked".
 */
export const DEFAULT_FALCON_CONNECT_TIMEOUT_MS = 30_000;
/** Connect-retry backoff: full jitter, uniform in [0, min(CAP, BASE * 2^attempt)). */
export const FALCON_CONNECT_RETRY_BASE_MS = 500;
export const FALCON_CONNECT_RETRY_CAP_MS = 30_000;

/** Full-jitter, capped exponential backoff for Falcon connect retries (attempt is 0-based). */
export function falconConnectRetryDelayMs(attempt: number, random: RandomSource): number {
  const ceiling = Math.min(
    FALCON_CONNECT_RETRY_CAP_MS,
    FALCON_CONNECT_RETRY_BASE_MS * 2 ** attempt
  );
  return Math.floor(random.next() * ceiling);
}

/** Errors that a connect retry can never fix (auth/credential lookup, no WebSocket runtime, config). */
const fatalConnectErrors = new WeakSet<object>();
function markFatal(e: unknown): unknown {
  if (e && typeof e === 'object') fatalConnectErrors.add(e);
  return e;
}
function isFatalConnectError(e: unknown): boolean {
  if (!e || typeof e !== 'object') return false;
  const name = (e as Error).name;
  return (
    fatalConnectErrors.has(e) ||
    name === 'FalconUnavailableError' ||
    name === 'FalconAuthRejectedError'
  );
}
/** Bound on the topology probe (request and body): a stalled probe resolves to REST. */
const PROBE_TIMEOUT_MS = 5000;

const entries = new WeakMap<object, Entry>();
/** Superseded selections whose connections existing workers may still use; closed by stopAllWorkers. */
const superseded = new WeakMap<object, Entry[]>();

/**
 * Content fingerprints of credential/TLS objects. configure() builds fresh auth objects even
 * when only unrelated settings change, so identity would force a needless new socket; the
 * fingerprint (a hash, never the secrets themselves) changes only when the values do.
 */
const fingerprints = new WeakMap<object, string>();
function hashString(str: string): string {
  // cyrb53: a fast 53-bit non-cryptographic hash, only used to compare configurations.
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}
function canonical(v: unknown): unknown {
  if (v === null || typeof v !== 'object') return typeof v === 'function' ? '[fn]' : v;
  // Secrets stay wrapped here: secret.ts digests them, so no plaintext reaches this module.
  if (isSecretLike(v)) return { secret: secretDigest(v) };
  if (Array.isArray(v)) return v.map(canonical);
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(v).sort()) out[k] = canonical((v as Record<string, unknown>)[k]);
  return out;
}
function fingerprint(o: object | undefined): string {
  if (!o) return '-';
  let fp = fingerprints.get(o);
  if (fp === undefined) {
    fp = hashString(JSON.stringify(canonical(o)));
    fingerprints.set(o, fp);
  }
  return fp;
}

/** Digests of resolved TLS material (hash only: the PEMs never leave auth.ts in plaintext form). */
const materialDigests = new WeakMap<object, string>();
/**
 * Fingerprint of the TLS settings AND the material they resolve to. Certificate/key/CA files
 * renewed in place keep the same paths, so the settings alone would not change; REST re-reads
 * them for a new configuration object, and Falcon must notice the same rotation.
 */
export function tlsFingerprint(cfg: ReturnType<FalconSelectionClient['getConfig']>): string {
  if (!cfg.mtls) return '-';
  let material: MtlsMaterial | undefined;
  try {
    material = getMtlsMaterial(cfg as unknown as CamundaConfig);
  } catch {
    material = undefined;
  }
  let digest = '-';
  if (material) {
    const known = materialDigests.get(material);
    if (known !== undefined) digest = known;
    else {
      digest = hashString(
        JSON.stringify([
          material.ca ?? null,
          material.cert ?? null,
          material.key ?? null,
          material.passphrase ?? null,
        ])
      );
      materialDigests.set(material, digest);
    }
  }
  return `${fingerprint(cfg.mtls)}:${digest}`;
}

/**
 * Key of the configuration a Falcon selection was made for. A worker compares it with the
 * current key to detect that its active subscription no longer matches the configuration.
 */
const authIdentities = new WeakMap<object, string>();

/**
 * Record an opaque identity for auth that the config does not describe (a bring-your-own
 * auth provider hydrates as NONE). Changing it invalidates the client's Falcon selection.
 */
export function setFalconAuthIdentity(client: object, identity: string | undefined): void {
  if (identity === undefined) authIdentities.delete(client);
  else authIdentities.set(client, identity);
}

export function falconSelectionKey(client: FalconSelectionClient): string {
  const cfg = client.getConfig();
  // The socket authenticates once at connect: a credentials change (same address) needs a
  // new connection, so the effective auth values are part of the key.
  return [
    cfg.falcon?.transport ?? 'rest',
    cfg.restAddress,
    cfg.restAddressExact ? 'exact' : 'v2',
    fingerprint(cfg.auth),
    fingerprint(cfg.oauth),
    `aud:${cfg.tokenAudience ?? ''}`,
    // TLS settings decide whether Falcon is usable at all, so a change invalidates the selection.
    tlsFingerprint(cfg),
    `prov:${authIdentities.get(client) ?? '-'}`,
  ].join('|');
}

/** Strip trailing slashes in linear time (a `/\/+$/` regex is polynomial on many '/'). */
export function stripTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47) end--;
  return s.slice(0, end);
}

/**
 * REST base without the `/v2` suffix the SDK appends. With `exact` (CAMUNDA_REST_ADDRESS_EXACT)
 * the address is the user's verbatim gateway prefix, so a trailing `/v2` is kept.
 */
export function restBase(restAddress: string, exact = false): string {
  const base = stripTrailingSlashes(restAddress);
  return exact ? base : base.replace(/\/v2$/i, '');
}

/**
 * Outcome of one `GET /v2/topology` probe:
 * - `nano`: the server advertises a Falcon endpoint;
 * - `absent`: the server answered 2xx without `nano.falconPath` (a Camunda 8 server). Definitive;
 * - `failed`: the probe did not get an answer (network error, timeout, abort) or got a non-2xx
 *   status. Transient: a later probe may succeed.
 */
export type TopologyProbeResult =
  { kind: 'nano'; info: NanoInfo } | { kind: 'absent' } | { kind: 'failed'; reason: string };

/** Short, log-safe reason for a failed probe (the error code when there is one). */
function probeFailureReason(e: unknown): string {
  const err = e as {
    code?: unknown;
    cause?: { code?: unknown; message?: unknown };
    message?: unknown;
  };
  const code = err?.cause?.code ?? err?.code;
  if (typeof code === 'string' && code) return code;
  const msg = err?.cause?.message ?? err?.message;
  return typeof msg === 'string' && msg ? msg : String(e);
}

/**
 * Probe a REST address for a Nano gateway, distinguishing a definitive "not Nano" answer from
 * a transient probe failure.
 */
export async function probeTopology(
  restAddress: string,
  fetchImpl: typeof fetch,
  headers: Record<string, string> = {},
  timeoutMs: number = PROBE_TIMEOUT_MS,
  signal?: AbortSignal
): Promise<TopologyProbeResult> {
  // Shutdown already ran: send nothing.
  if (signal?.aborted) return { kind: 'failed', reason: 'aborted' };
  // A liveness bound: it must fire even when the client's clock is pinned.
  const deadline = liveClock.deadline(timeoutMs);
  // Shutdown/supersession cancels a pending probe like the deadline does.
  const cancel = new AbortController();
  const onAbort = () => cancel.abort();
  deadline.signal.addEventListener('abort', onAbort, { once: true });
  signal?.addEventListener('abort', onAbort, { once: true });
  const timedOut = new Promise<TopologyProbeResult>((resolve) =>
    cancel.signal.addEventListener('abort', () =>
      resolve({
        kind: 'failed',
        reason: signal?.aborted ? 'aborted' : `timed out after ${timeoutMs} ms`,
      })
    )
  );
  const probe = async (): Promise<TopologyProbeResult> => {
    const res = await fetchImpl(`${stripTrailingSlashes(restAddress)}/topology`, {
      headers: { accept: 'application/json', ...headers },
      signal: cancel.signal,
      // fetch strips only Authorization on a cross-origin redirect: with any other credential
      // header (custom auth provider) a redirect fails the probe (REST fallback) instead.
      ...(Object.keys(headers).some((k) => k.toLowerCase() !== 'authorization')
        ? { redirect: 'error' as const }
        : {}),
    });
    if (!res.ok) {
      await discardResponseBody(res);
      return { kind: 'failed', reason: `HTTP ${res.status}` };
    }
    // A body-read / parse failure (connection dropped after the headers, truncated JSON)
    // propagates to the outer catch as a `failed` probe: only a parsed body proves absence.
    const body: any = await res.json();
    const nano = body?.nano;
    if (nano && typeof nano.falconPath === 'string' && nano.falconPath) {
      return {
        kind: 'nano',
        info: {
          engine: String(nano.engine ?? 'nanobpmn'),
          version: nano.version ? String(nano.version) : undefined,
          falconPath: nano.falconPath,
        },
      };
    }
    return { kind: 'absent' };
  };
  try {
    // Race the deadline too: a fetch implementation that ignores the signal must not hang selection.
    return await Promise.race([
      probe().catch(
        (e): TopologyProbeResult => ({ kind: 'failed', reason: probeFailureReason(e) })
      ),
      timedOut,
    ]);
  } catch (e) {
    return { kind: 'failed', reason: probeFailureReason(e) };
  } finally {
    signal?.removeEventListener('abort', onAbort);
    deadline.dispose();
  }
}

/**
 * Probe a REST address for a Nano gateway. Returns the advertised Falcon info, or
 * null for a server without Falcon (Camunda 8) or when the probe fails.
 */
export async function detectNano(
  restAddress: string,
  fetchImpl: typeof fetch,
  headers: Record<string, string> = {},
  timeoutMs: number = PROBE_TIMEOUT_MS,
  signal?: AbortSignal
): Promise<NanoInfo | null> {
  const r = await probeTopology(restAddress, fetchImpl, headers, timeoutMs, signal);
  return r.kind === 'nano' ? r.info : null;
}

/**
 * Settle with `p`, or with `fallback()` after `ms`. A liveness bound on a selection step
 * (credential lookup, module load) that might never settle: it fires even when the client's
 * clock is pinned.
 */
export async function within<T>(
  p: Promise<T>,
  ms: number,
  fallback: () => T | Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  const deadline = liveClock.deadline(ms);
  let onAbort: (() => void) | undefined;
  const timedOut = new Promise<'timeout'>((resolve) => {
    deadline.signal.addEventListener('abort', () => resolve('timeout'));
    // Abandoning the selection (shutdown / supersession) settles at once and disposes the timer.
    if (signal) {
      onAbort = () => resolve('timeout');
      if (signal.aborted) resolve('timeout');
      else signal.addEventListener('abort', onAbort, { once: true });
    }
  });
  try {
    const r = await Promise.race([p, timedOut]);
    return r === 'timeout' ? await fallback() : (r as T);
  } finally {
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    deadline.dispose();
  }
}

/** The fetch the client sends requests with (user agent, mTLS), or the global one. */
function clientFetch(client: FalconSelectionClient): typeof fetch {
  const f = (client as any)._fetch;
  return typeof f === 'function' ? f : fetch;
}

/** Test seam: replace the dynamic transport import. */
let loadTransportModule: () => Promise<typeof import('./transport')> = () => import('./transport');
export function _setTransportLoader(loader?: () => Promise<typeof import('./transport')>): void {
  loadTransportModule = loader ?? (() => import('./transport'));
}

/** The current Falcon connect bound (`CAMUNDA_FALCON_CONNECT_TIMEOUT_MS`), or the default. */
function connectTimeoutOrDefault(client: FalconSelectionClient): number {
  const t = client.getConfig().falcon?.connectTimeoutMs;
  return t !== undefined && t > 0 ? t : DEFAULT_FALCON_CONNECT_TIMEOUT_MS;
}

async function select(
  client: FalconSelectionClient,
  entry: Entry
): Promise<WorkerTransportSelection> {
  const cfg = client.getConfig();
  const mode = cfg.falcon?.transport ?? 'rest';
  const boundAddress = cfg.restAddress;
  const boundExact = cfg.restAddressExact === true;
  // The socket keeps this URL for its lifetime; never hand it another endpoint's credentials.
  // Exact-address mode changes the socket URL without changing restAddress, so it is part of the endpoint.
  const endpointChanged = () => {
    const now = client.getConfig();
    return now.restAddress !== boundAddress || (now.restAddressExact === true) !== boundExact;
  };
  // A (re)connect must also stop once configure() made the socket ineligible: TLS settings
  // other than the ones this socket was built with, or a mode that no longer uses Falcon.
  const boundTls = tlsFingerprint(cfg);
  const ineligible = () => {
    const now = client.getConfig();
    const m = now.falcon?.transport;
    return tlsFingerprint(now) !== boundTls || (m !== 'auto' && m !== 'falcon');
  };
  const boundHeaders = async () => {
    if (endpointChanged())
      throw new Error('falcon: client endpoint changed; not sending credentials');
    if (ineligible()) {
      // Never reconnect again: workers move off this socket when they recheck eligibility.
      entry.transport?.close();
      throw new Error('falcon: configuration no longer allows the Falcon socket');
    }
    const h = await client.getAuthHeaders();
    if (endpointChanged())
      throw new Error('falcon: client endpoint changed; not sending credentials');
    if (ineligible()) {
      // Never reconnect again: workers move off this socket when they recheck eligibility.
      entry.transport?.close();
      throw new Error('falcon: configuration no longer allows the Falcon socket');
    }
    return h;
  };
  const log = client.logger().scope('falcon');
  // The mode can change after a worker was created (autoStart: false + reconfigure): honour it.
  if (mode !== 'auto' && mode !== 'falcon') return { kind: 'rest' };
  let tls: MtlsMaterial | undefined;
  if (cfg.mtls) {
    // Custom TLS rides on the `ws` package (Node only), with the very material the REST
    // dispatcher uses. When that is impossible, say why once and stay on REST.
    const unsupported = (why: string): WorkerTransportSelection => {
      const msg = `falcon: custom TLS (mTLS / CA) settings ${why}`;
      if (mode === 'falcon') throw new Error(`${msg}; set CAMUNDA_WORKER_TRANSPORT=rest or auto`);
      log.info(`${msg}; job workers use REST`);
      return { kind: 'rest' };
    };
    // Undefined outside Node (a browser WebSocket cannot carry TLS) or when unreadable.
    tls = getMtlsMaterial(cfg as unknown as CamundaConfig, log as any);
    if (!tls) return unsupported('cannot be applied to the Falcon socket in this runtime');
    let available = false;
    try {
      available = await within(
        loadTransportModule().then((m) => m.isWsAvailable()),
        connectTimeoutOrDefault(client),
        () => false,
        entry.abort.signal
      );
    } catch {
      available = false;
    }
    if (entry.closed || entry.retired) return { kind: 'rest' };
    if (!available)
      return unsupported(
        'need the optional peer dependency "ws" on the Falcon socket, and it is not installed (npm install ws)'
      );
    if (entry.closed) return { kind: 'rest' };
  }
  let path = DEFAULT_FALCON_PATH;
  /** The probe's answer (auto mode); forced `falcon` probes lazily, for leased workers only. */
  let probed: NanoInfo | null | undefined;
  /**
   * One topology probe with endpoint-bound credentials; null when the selection no longer
   * applies (shutdown, supersession, or a reconfigured endpoint / TLS / mode).
   */
  const probeOnce = async (): Promise<TopologyProbeResult | null> => {
    // configure() may have run during the asynchronous `ws` check: the probe would pair this
    // selection's endpoint with the client's new fetch (and its new mTLS identity).
    if (entry.closed || entry.retired || endpointChanged() || ineligible()) return null;
    // The probe's credential lookup shares its bound: a token request that never answers
    // must not keep the selection (and every worker awaiting it) pending forever.
    const probeHeaders = await within(
      boundHeaders().catch(() => ({})),
      PROBE_TIMEOUT_MS,
      () => ({}),
      entry.abort.signal
    );
    // configure() may have run while credentials were looked up: the client's fetch could now
    // carry a replacement mTLS identity that must never reach this selection's old endpoint.
    if (entry.closed || entry.retired || endpointChanged() || ineligible()) return null;
    const r = await probeTopology(
      cfg.restAddress,
      clientFetch(client),
      probeHeaders,
      PROBE_TIMEOUT_MS,
      entry.abort.signal
    );
    // The probe answered for the endpoint this selection started with; a reconfigure
    // since then means this result (and any socket to that endpoint) no longer applies.
    if (entry.closed || entry.retired || endpointChanged()) return null;
    return r;
  };
  /** Auto mode: the first topology probe failed transiently (re-probed in the background). */
  let probeFailure: string | undefined;
  if (mode === 'auto') {
    const r = await probeOnce();
    if (!r) return { kind: 'rest' };
    if (r.kind === 'absent') {
      log.info('falcon.probe: server advertises no Falcon endpoint; job workers use REST');
      return { kind: 'rest' };
    }
    if (r.kind === 'failed') {
      probeFailure = r.reason;
    } else {
      path = r.info.falconPath;
      probed = r.info;
    }
  }
  let leaseSupport: Promise<boolean> | undefined;
  const leaseSupportOf = (): Promise<boolean> => {
    leaseSupport ??= (async () => {
      // A gateway advertising `nano.falconPath` supports leased activation over Falcon (no separate
      // capability flag); `probed` is set only when it did.
      if (probed !== undefined) return true;
      // After shutdown (or supersession) no topology request may be issued.
      if (entry.closed || entry.retired || endpointChanged()) return false;
      const probeHeaders = await within(
        boundHeaders().catch(() => ({})),
        PROBE_TIMEOUT_MS,
        () => ({}),
        entry.abort.signal
      );
      if (entry.closed || entry.retired || endpointChanged()) return false;
      const nano = await detectNano(
        cfg.restAddress,
        clientFetch(client),
        probeHeaders,
        PROBE_TIMEOUT_MS,
        entry.abort.signal
      );
      return !entry.closed && !entry.retired && !endpointChanged() && nano !== null;
    })().catch(() => false);
    return leaseSupport;
  };
  // Shutdown (stopAllWorkers) ran while the probe was in flight: open nothing.
  if (entry.closed) return { kind: 'rest' };
  const url = (mod: typeof import('./transport')) =>
    mod.falconUrl(restBase(cfg.restAddress, cfg.restAddressExact === true), path);
  // Read per attempt: a configure() that only changes the timeout keeps this selection (the
  // timeout is not part of its key), so later attempts must use the current value.
  const connectTimeoutMs = () => connectTimeoutOrDefault(client);
  // Credential lookup / reconfiguration failures are not transient connect failures.
  const headers = async () => {
    try {
      return await boundHeaders();
    } catch (e) {
      throw markFatal(e);
    }
  };
  const attempt = async (): Promise<FalconWorkerTransportSelection> => {
    let transport: FalconTransport | undefined;
    try {
      const mod = await within(
        loadTransportModule(),
        connectTimeoutMs(),
        () => {
          if (entry.abort.signal.aborted) throw markFatal(new Error('falcon: selection abandoned'));
          throw new Error(
            `falcon: loading the transport module did not complete within ${connectTimeoutMs()}ms`
          );
        },
        entry.abort.signal
      );
      if (entry.closed || entry.retired) throw markFatal(new Error('falcon: selection abandoned'));
      transport = new mod.FalconTransport({
        url: url(mod),
        headers,
        // Re-read on every (re)connect of this transport, not only the first handshake.
        connectTimeoutMs,
        warn: (m) => log.warn(m),
        tls,
        clock: client.clock,
        random: client.random,
        // Pushed jobs count as activations on the client's gate, as over REST.
        // A job from a previous endpoint says nothing about the current one: drop its outcome.
        onOutcome: (cls, status) => {
          if (endpointChanged()) return;
          (client as any)._bp?.recordOutcome?.(cls, status);
        },
      });
      // Recorded before the handshake so shutdown (closeEntry) can close a pending socket at once.
      entry.transport = transport;
      await transport.connect();
      return {
        kind: 'falcon',
        transport,
        module: mod,
        restAddress: boundAddress,
        leaseSupport: leaseSupportOf,
      };
    } catch (e) {
      transport?.close();
      if (entry.transport === transport) entry.transport = undefined;
      throw e;
    }
  };
  const clock = client.clock ?? liveClock;
  const random = client.random ?? liveRandom;
  /** Closed, retired, or stale: the client was reconfigured since this selection began. */
  const abandoned = () => {
    if (entry.closed || entry.retired) return true;
    let current: string | undefined;
    try {
      current = falconSelectionKey(client);
    } catch {
      current = undefined;
    }
    if (current === entry.key) return false;
    // Reconfigured while workers sat on REST (nothing re-selected): retire this selection so
    // the background loop stops and any socket it opened closes.
    if (entries.get(client) === entry) entries.delete(client);
    retireEntry(entry);
    return true;
  };
  /** Retry `attempt` with jittered, capped backoff; null once the selection is abandoned. */
  const retryLoop = async (
    first: number,
    onFailure: (e: unknown, n: number, delayMs: number) => void
  ): Promise<FalconWorkerTransportSelection | null> => {
    for (let n = first; ; n++) {
      const delayMs = falconConnectRetryDelayMs(n - 1, random);
      try {
        await clock.sleep(delayMs, entry.abort.signal);
      } catch {
        return null; // shutdown / supersession aborted the backoff
      }
      if (abandoned()) return null;
      try {
        return await attempt();
      } catch (e) {
        if (abandoned()) return null;
        if (isFatalConnectError(e)) throw e;
        onFailure(e, n + 1, falconConnectRetryDelayMs(n, random));
      }
    }
  };
  /** Hand a background-upgrade result to the selection (workers on REST move to Falcon). */
  const adoptUpgrade = (
    upgrade: Promise<FalconWorkerTransportSelection | null>
  ): Promise<FalconWorkerTransportSelection | null> =>
    upgrade.then(
      (sel) => {
        if (!sel) return null;
        if (abandoned()) {
          sel.transport.close();
          return null;
        }
        log.info('falcon.reprobe: Falcon connected; moving job workers from REST to Falcon');
        // Workers created from now on select Falcon directly.
        entry.selection = Promise.resolve(sel);
        return sel;
      },
      () => null
    );
  const reprobeConnectFailed = (err: unknown, n: number) =>
    log.info(`falcon.reprobe: attempt ${n} failed (${errMessage(err)}); workers stay on REST`);
  if (probeFailure !== undefined) {
    // A failed probe (network error, timeout, non-2xx) is not proof that the server lacks
    // Falcon: use REST for now and re-probe the topology in the background with backoff.
    log.warn(
      `falcon.unavailable: topology probe failed (${probeFailure}); re-probing in the background`
    );
    const topologyLoop = async (): Promise<FalconWorkerTransportSelection | null> => {
      for (let n = 1; ; n++) {
        try {
          await clock.sleep(falconConnectRetryDelayMs(n - 1, random), entry.abort.signal);
        } catch {
          return null; // shutdown / supersession aborted the backoff
        }
        if (abandoned()) return null;
        const r = await probeOnce();
        if (!r || abandoned()) return null;
        if (r.kind === 'absent') {
          log.info(
            'falcon.reprobe: server advertises no Falcon endpoint; job workers stay on REST'
          );
          return null;
        }
        if (r.kind === 'failed') {
          log.info(
            `falcon.reprobe: topology probe attempt ${n + 1} failed (${r.reason}); workers stay on REST`
          );
          continue;
        }
        path = r.info.falconPath;
        probed = r.info;
        try {
          return await attempt();
        } catch (e) {
          if (abandoned() || isFatalConnectError(e)) return null;
          reprobeConnectFailed(e, n + 1);
          return await retryLoop(n + 1, reprobeConnectFailed);
        }
      }
    };
    return { kind: 'rest', upgrade: adoptUpgrade(topologyLoop()) };
  }
  try {
    return await attempt();
  } catch (e) {
    if (abandoned()) {
      if (mode === 'falcon') throw e;
      return { kind: 'rest' };
    }
    if (mode === 'falcon') {
      // Forced Falcon never falls back to REST: retry until connected or shut down.
      if (isFatalConnectError(e)) throw e;
      log.warn(`falcon.connect.failed: attempt 1 failed (${errMessage(e)}); retrying with backoff`);
      const sel = await retryLoop(1, (err, n) =>
        log.warn(
          `falcon.connect.failed: attempt ${n} failed (${errMessage(err)}); retrying with backoff`
        )
      );
      if (!sel) throw new Error('falcon: connect abandoned (workers stopped or reconfigured)');
      log.info('falcon.connect: connected after retry');
      return sel;
    }
    log.warn('falcon.unavailable: falling back to REST for job workers', e);
    if (isFatalConnectError(e)) return { kind: 'rest' };
    // A slow or failed handshake is not proof that Falcon is blocked: keep re-probing in the
    // background and move workers to Falcon once it connects.
    const upgrade = adoptUpgrade(retryLoop(1, reprobeConnectFailed));
    return { kind: 'rest', upgrade };
  }
}

function errMessage(e: unknown): string {
  return (e as Error)?.message ?? String(e);
}

/**
 * Resolve the job-worker transport for a client. The selection (probe + connect)
 * runs once per client; every worker — including workers created while it is in
 * flight — awaits the same promise, so none falls back to REST prematurely.
 *
 * With `CAMUNDA_WORKER_TRANSPORT=falcon` a failure rejects (and is not cached, so
 * a later start can retry); with `auto` any failure resolves to REST.
 */
export function selectWorkerTransport(
  client: FalconSelectionClient
): Promise<WorkerTransportSelection> {
  const key = falconSelectionKey(client);
  const existing = entries.get(client);
  if (existing) {
    if (existing.key === key) return existing.selection;
    // Reconfigured (mode or endpoint): reselect, but keep the old connection for workers still on it.
    const list = superseded.get(client) ?? [];
    list.push(existing);
    superseded.set(client, list);
    entries.delete(client);
    retireEntry(existing);
  }
  const entry = { key, abort: new AbortController() } as Entry;
  entry.selection = select(client, entry);
  entries.set(client, entry);
  entry.selection.catch(() => {
    if (entries.get(client) === entry) entries.delete(client);
  });
  return entry.selection;
}

/** Close the client's Falcon connection, if one was opened (used by stopAllWorkers). */
export function closeFalconTransport(client: object): void {
  const old = superseded.get(client) ?? [];
  superseded.delete(client);
  for (const e of old) closeEntry(e);
  const entry = entries.get(client);
  if (!entry) return;
  entries.delete(client);
  closeEntry(entry);
}

/** A superseded selection's socket closes once its workers have moved off it. */
function retireEntry(entry: Entry): void {
  entry.retired = true;
  entry.abort.abort();
  entry.transport?.retire();
  void entry.selection.then(
    (s) => {
      if (s.kind === 'falcon') s.transport.retire();
    },
    () => {}
  );
}

function closeEntry(entry: Entry): void {
  entry.closed = true;
  entry.abort.abort();
  entry.transport?.close();
  // A selection still in flight closes its transport when it lands.
  void entry.selection.then(
    (s) => {
      if (s.kind === 'falcon') s.transport.close();
    },
    () => {}
  );
}
