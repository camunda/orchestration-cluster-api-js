// Worker transport selection (REST or Falcon), once per client.
//
// Small and eager by design: the Falcon transport itself is reached only via the
// dynamic `import('./transport')` below, so a REST-only consumer never loads it.
import { type Clock, liveClock } from '../clock';
import type { RandomSource } from '../random';
import type { FalconTransport } from './transport';

/** Job-worker transport mode (`CAMUNDA_WORKER_TRANSPORT`). */
export type WorkerTransportMode = 'auto' | 'rest' | 'falcon';

/** The transport a job worker actually uses; `'pending'` until selection has completed. */
export type WorkerTransportKind = 'pending' | 'rest' | 'falcon';

export type WorkerTransportSelection =
  | { kind: 'rest' }
  | {
      kind: 'falcon';
      transport: FalconTransport;
      module: typeof import('./transport');
      /** The REST address this socket was selected for. */
      restAddress: string;
    };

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
    falcon: { transport: WorkerTransportMode };
    /** Custom TLS (mTLS / private CA): the WebSocket cannot carry it, so Falcon is not used. */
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
}

/** Falcon path used by `CAMUNDA_WORKER_TRANSPORT=falcon` (auto uses the advertised path). */
const DEFAULT_FALCON_PATH = '/falcon';
/** Bound on the Falcon handshake: a blackholed upgrade falls back to REST (auto) instead of hanging. */
const FALCON_CONNECT_TIMEOUT_MS = 5000;
/** Bound on the topology probe (request and body): a stalled probe resolves to REST. */
const PROBE_TIMEOUT_MS = 5000;

const entries = new WeakMap<object, Entry>();
/** Superseded selections whose connections existing workers may still use; closed by stopAllWorkers. */
const superseded = new WeakMap<object, Entry[]>();

/** Stable per-object ids, so a key can name a credentials object without holding its secrets. */
const objectIds = new WeakMap<object, number>();
let nextObjectId = 1;
function objectId(o: object | undefined): string {
  if (!o) return '-';
  let id = objectIds.get(o);
  if (id === undefined) {
    id = nextObjectId++;
    objectIds.set(o, id);
  }
  return String(id);
}

function selectionKey(client: FalconSelectionClient): string {
  const cfg = client.getConfig();
  // The socket authenticates once at connect: a credentials change (same address) needs a
  // new connection, so the auth objects (replaced by every configure()) are part of the key.
  return [
    cfg.falcon.transport,
    cfg.restAddress,
    cfg.restAddressExact ? 'exact' : 'v2',
    objectId(cfg.auth),
    objectId(cfg.oauth),
    // TLS settings decide whether Falcon is usable at all, so a change invalidates the selection.
    objectId(cfg.mtls),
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
 * Probe a REST address for a Nano gateway. Returns the advertised Falcon info, or
 * null for a server without Falcon (Camunda 8) or when the probe fails.
 */
export async function detectNano(
  restAddress: string,
  fetchImpl: typeof fetch,
  headers: Record<string, string> = {},
  timeoutMs: number = PROBE_TIMEOUT_MS
): Promise<NanoInfo | null> {
  // A liveness bound: it must fire even when the client's clock is pinned.
  const deadline = liveClock.deadline(timeoutMs);
  const timedOut = new Promise<null>((resolve) =>
    deadline.signal.addEventListener('abort', () => resolve(null))
  );
  const probe = async (): Promise<NanoInfo | null> => {
    const res = await fetchImpl(`${stripTrailingSlashes(restAddress)}/topology`, {
      headers: { accept: 'application/json', ...headers },
      signal: deadline.signal,
    });
    if (!res.ok) return null;
    const body: any = await res.json().catch(() => ({}));
    const nano = body?.nano;
    if (nano && typeof nano.falconPath === 'string' && nano.falconPath) {
      return {
        engine: String(nano.engine ?? 'nanobpmn'),
        version: nano.version ? String(nano.version) : undefined,
        falconPath: nano.falconPath,
      };
    }
    return null;
  };
  try {
    // Race the deadline too: a fetch implementation that ignores the signal must not hang selection.
    return await Promise.race([probe().catch(() => null), timedOut]);
  } catch {
    /* unreachable or not Nano: stay on REST */
    return null;
  } finally {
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

async function select(
  client: FalconSelectionClient,
  entry: Entry
): Promise<WorkerTransportSelection> {
  const cfg = client.getConfig();
  const mode = cfg.falcon.transport;
  const boundAddress = cfg.restAddress;
  const boundExact = cfg.restAddressExact === true;
  // The socket keeps this URL for its lifetime; never hand it another endpoint's credentials.
  // Exact-address mode changes the socket URL without changing restAddress, so it is part of the endpoint.
  const endpointChanged = () => {
    const now = client.getConfig();
    return now.restAddress !== boundAddress || (now.restAddressExact === true) !== boundExact;
  };
  const boundHeaders = async () => {
    if (endpointChanged())
      throw new Error('falcon: client endpoint changed; not sending credentials');
    const h = await client.getAuthHeaders();
    if (endpointChanged())
      throw new Error('falcon: client endpoint changed; not sending credentials');
    return h;
  };
  const log = client.logger().scope('falcon');
  // The mode can change after a worker was created (autoStart: false + reconfigure): honour it.
  if (mode !== 'auto' && mode !== 'falcon') return { kind: 'rest' };
  if (cfg.mtls) {
    // The REST client applies custom TLS through its fetch dispatcher; the WebSocket would not.
    const msg = 'falcon: custom TLS (mTLS / CA) settings are not supported by the Falcon socket';
    if (mode === 'falcon') throw new Error(`${msg}; set CAMUNDA_WORKER_TRANSPORT=rest or auto`);
    log.info(`${msg}; job workers use REST`);
    return { kind: 'rest' };
  }
  let path = DEFAULT_FALCON_PATH;
  if (mode === 'auto') {
    const nano = await detectNano(
      cfg.restAddress,
      clientFetch(client),
      await boundHeaders().catch(() => ({}))
    );
    // The probe answered for the endpoint this selection started with; a reconfigure
    // since then means this result (and any socket to that endpoint) no longer applies.
    if (endpointChanged()) return { kind: 'rest' };
    if (!nano) {
      log.info('falcon.probe: server advertises no Falcon endpoint; job workers use REST');
      return { kind: 'rest' };
    }
    path = nano.falconPath;
  }
  // Shutdown (stopAllWorkers) ran while the probe was in flight: open nothing.
  if (entry.closed) return { kind: 'rest' };
  let mod: typeof import('./transport');
  let transport: FalconTransport | undefined;
  try {
    mod = await loadTransportModule();
    if (entry.closed) return { kind: 'rest' };
    transport = new mod.FalconTransport({
      url: mod.falconUrl(restBase(cfg.restAddress, cfg.restAddressExact === true), path),
      headers: boundHeaders,
      connectTimeoutMs: FALCON_CONNECT_TIMEOUT_MS,
      warn: (m) => log.warn(m),
      clock: client.clock,
      random: client.random,
    });
    // Recorded before the handshake so shutdown (closeEntry) can close a pending socket at once.
    entry.transport = transport;
    await transport.connect();
  } catch (e) {
    transport?.close();
    if (entry.transport === transport) entry.transport = undefined;
    if (mode === 'falcon') throw e;
    log.warn('falcon.unavailable: falling back to REST for job workers', e);
    return { kind: 'rest' };
  }
  return { kind: 'falcon', transport, module: mod, restAddress: boundAddress };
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
  const key = selectionKey(client);
  const existing = entries.get(client);
  if (existing) {
    if (existing.key === key) return existing.selection;
    // Reconfigured (mode or endpoint): reselect, but keep the old connection for workers still on it.
    const list = superseded.get(client) ?? [];
    list.push(existing);
    superseded.set(client, list);
    entries.delete(client);
  }
  const entry = { key } as Entry;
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

function closeEntry(entry: Entry): void {
  entry.closed = true;
  entry.transport?.close();
  // A selection still in flight closes its transport when it lands.
  void entry.selection.then(
    (s) => {
      if (s.kind === 'falcon') s.transport.close();
    },
    () => {}
  );
}
