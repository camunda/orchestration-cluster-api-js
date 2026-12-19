// Falcon transport (Nano's WebSocket job-streaming protocol).
//
// This module is only ever reached through a dynamic `import()` (see
// ./selection.ts), so a REST-only consumer never loads it.
//
// One persistent WebSocket per client multiplexes:
//   * job subscriptions (welcome -> subscribe -> job push, replenished by
//     jobCredits; completeJob/failJob/throwError as unmetered drains), and
//   * createInstance (corr-correlated commandResult, awaitCompletion via
//     instanceCompleted), gated by the server's submission-credit window.
//
// Ported from @nanobpm/nano-sdk (https://github.com/jwulf/nano-sdk-js).
import { type Clock, liveClock } from '../clock';
import { liveRandom, type RandomSource } from '../random';
import {
  ConnectTimeoutError,
  FalconUnavailableError,
  MalformedFrameError,
  SubmissionTimeoutError,
} from './errors';
import { stripTrailingSlashes } from './selection';

type Json = Record<string, unknown>;

/** Constructor shape shared by the global `WebSocket` and the `ws` package. */
export type WebSocketImpl = new (url: string, init?: any) => WebSocket;

/** Encode an outbound Falcon frame. */
export function encodeFrame(frame: Json): string {
  // bigint values travel as strings, as in the REST body serializer.
  return JSON.stringify(frame, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
}

/**
 * Decode an inbound Falcon frame. Returns `null` for anything that is not a JSON
 * object with a string `type` — such frames are dropped, never guessed at.
 */
export function decodeFrame(data: unknown): Json | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(typeof data === 'string' ? data : String(data));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (typeof (parsed as Json).type !== 'string') return null;
  return parsed as Json;
}

/** Build the ws:// or wss:// Falcon URL from a REST base (without /v2) and a path. */
export function falconUrl(restBase: string, path: string): string {
  let base = stripTrailingSlashes(restBase);
  if (base.startsWith('https://')) base = `wss://${base.slice('https://'.length)}`;
  else if (base.startsWith('http://')) base = `ws://${base.slice('http://'.length)}`;
  return base + (path.startsWith('/') ? path : `/${path}`);
}

/**
 * Resolve a WebSocket implementation: the global `WebSocket` (browsers, Deno,
 * Node.js 22+) or, failing that, the optional peer dependency `ws`.
 */
/** Test seam: replace the dynamic `ws` import. */
let importWs: (specifier: string) => Promise<any> = (specifier) =>
  import(/* @vite-ignore */ specifier);
export function _setWsImporter(importer?: (specifier: string) => Promise<any>): void {
  importWs = importer ?? ((specifier) => import(/* @vite-ignore */ specifier));
}

/**
 * Load the optional peer dependency `ws`. Unlike the global WebSocket it accepts TLS options
 * (`ca`, `cert`, `key`, `passphrase`), so it carries mTLS / a private CA (issue #873).
 */
export async function loadWsWebSocket(): Promise<WebSocketImpl> {
  // Non-literal specifier: bundlers leave it alone, and `ws` stays an optional peer.
  const specifier = 'ws';
  let mod: any;
  try {
    mod = await importWs(specifier);
  } catch {
    throw new FalconUnavailableError(
      'custom TLS (mTLS / CA) on the Falcon socket needs the optional peer dependency "ws", which is not installed. Install it (npm install ws) or set CAMUNDA_WORKER_TRANSPORT=rest.'
    );
  }
  const impl = mod?.default?.WebSocket ?? mod?.WebSocket ?? mod?.default;
  if (typeof impl !== 'function') {
    throw new FalconUnavailableError('the "ws" module does not export a WebSocket constructor');
  }
  return impl as WebSocketImpl;
}

/** True when `ws` can be loaded (it is an optional peer dependency). */
export async function isWsAvailable(): Promise<boolean> {
  try {
    await loadWsWebSocket();
    return true;
  } catch {
    return false;
  }
}

export async function loadWebSocket(): Promise<WebSocketImpl> {
  const g = globalThis as { WebSocket?: WebSocketImpl };
  if (typeof g.WebSocket === 'function') return g.WebSocket;
  // Non-literal specifier: bundlers leave it alone, and `ws` stays an optional peer.
  const specifier = 'ws';
  let mod: any;
  try {
    mod = await importWs(specifier);
  } catch {
    throw new FalconUnavailableError(
      'this runtime has no global WebSocket (Node.js < 22) and the optional peer dependency "ws" is not installed. Install it (npm install ws) or set CAMUNDA_WORKER_TRANSPORT=rest.'
    );
  }
  const impl = mod?.default?.WebSocket ?? mod?.WebSocket ?? mod?.default;
  if (typeof impl !== 'function') {
    throw new FalconUnavailableError('the "ws" module does not export a WebSocket constructor');
  }
  return impl as WebSocketImpl;
}

type Completion = { processCompleted: boolean; variables: unknown; processInstanceKey: string };

export interface JobFrame {
  jobKey: string;
  type: string;
  processInstanceKey: string;
  variables?: Record<string, unknown>;
  customHeaders?: Record<string, unknown>;
  retries?: number;
  [k: string]: unknown;
}

export interface Subscription {
  jobType: string;
  worker: string;
  credits: number;
  timeoutMs: number;
  fetchVariables: string[] | null;
  /**
   * Activate pushed jobs under a lease: each pushed job then carries a `jobLeaseToken` that
   * its completeJob/failJob/throwError must echo. Only sent when true, so a server without
   * lease support never receives the field.
   */
  withLease?: boolean;
  onJob: (job: JobFrame) => void;
}

export interface FalconTransportOptions {
  /** ws:// or wss:// endpoint. */
  url: string;
  /** Headers for the upgrade request (auth); re-read on every (re)connect. */
  headers?: () => Promise<Record<string, string>>;
  /** Default bound (ms) on waiting for a submission credit; unset waits indefinitely. */
  submitTimeoutMs?: number;
  /**
   * Bound (ms) on the handshake; unset/0 waits indefinitely. A function is re-read on every
   * (re)connect, so a configure() that changes the timeout also applies to reconnects of a live
   * transport.
   */
  connectTimeoutMs?: number | (() => number | undefined);
  /** WebSocket implementation (defaults to {@link loadWebSocket}, or `ws` when `tls` is set). */
  WebSocket?: WebSocketImpl;
  /**
   * Custom TLS material (mTLS client cert/key, private CA) — the same resolved object the REST
   * transport uses. Requires the `ws` package on Node; never used in browsers.
   */
  tls?: { ca?: string; cert?: string; key?: string; passphrase?: string };
  /** Warning sink for dropped frames. */
  warn?: (msg: string) => void;
  /** Cadence of the reconnect backoff and heartbeat (default: the live clock). */
  clock?: Clock;
  /** Jitter source for the reconnect backoff (default: the live random source). */
  random?: RandomSource;
}

interface Pending {
  resolve: (v: { status: number; body: unknown }) => void;
  reject: (e: unknown) => void;
}

interface CreditWaiter {
  grant: () => void;
  fail: (e: unknown) => void;
}

/** True when headers can be passed to the WebSocket constructor (a server runtime, not a browser or Web Worker). */
function canSendHeaders(): boolean {
  const g = globalThis as {
    window?: unknown;
    document?: unknown;
    importScripts?: unknown;
    WorkerGlobalScope?: unknown;
    process?: { versions?: { node?: unknown } };
  };
  if (typeof g.window !== 'undefined' || typeof g.document !== 'undefined') return false;
  // Browser Web Workers (dedicated/shared/service) have neither window nor document.
  if (typeof g.importScripts === 'function' || typeof g.WorkerGlobalScope !== 'undefined')
    return false;
  // Only server runtimes (Node, and Bun/Deno which expose process.versions.node) accept headers.
  return typeof g.process?.versions?.node === 'string';
}

/** TLS material per transport, outside the instance so inspection cannot reach it. */
const transportTls = new WeakMap<object, NonNullable<FalconTransportOptions['tls']>>();
/**
 * The live socket per transport, also outside the instance: a connected TLS socket retains the
 * key and passphrase it was created with, so an inspectable `ws` field would leak them.
 */
const transportSockets = new WeakMap<object, WebSocket>();

/** Minimum pause before a Falcon reconnect after a lost link (parity with the Ada kernel). */
export const FALCON_RECONNECT_FLOOR_MS = 250;
/** Maximum Falcon reconnect delay. */
export const FALCON_RECONNECT_MAX_MS = 2000;

/**
 * Equal-jitter exponential backoff for Falcon reconnects: with
 * `cap = min(MAX, 2 * FLOOR * 2^attempt)`, the delay is uniform in `[cap/2, cap)`.
 * Attempt 0 waits 250-500 ms, so no reconnect is ever scheduled sooner than the floor,
 * which avoids a reconnect storm when many workers lose the link at once.
 */
export function falconReconnectDelayMs(attempt: number, random: RandomSource): number {
  const cap = Math.min(FALCON_RECONNECT_MAX_MS, 2 * FALCON_RECONNECT_FLOOR_MS * 2 ** attempt);
  const half = cap / 2;
  return Math.max(FALCON_RECONNECT_FLOOR_MS, Math.floor(half + random.next() * half));
}

export class FalconTransport {
  readonly url: string;
  private get ws(): WebSocket | null {
    return transportSockets.get(this) ?? null;
  }
  private set ws(v: WebSocket | null) {
    if (v) transportSockets.set(this, v);
    else transportSockets.delete(this);
  }
  private open = false;
  private corr = 0;
  private pending = new Map<number, Pending>();
  private awaits = new Map<
    number,
    { resolve: (v: Completion) => void; reject: (e: unknown) => void }
  >();
  private subs = new Map<string, Subscription>();
  /** Aborts the running heartbeat loop. */
  private heartbeat: AbortController | null = null;
  private connectPromise: Promise<void> | null = null;
  private closed = false;
  /** Superseded by a reconfiguration: drain, then close; never reconnect. */
  private retiring = false;
  /** Activations delivered on this socket whose handler or terminal commands have not settled. */
  private holds = 0;
  private reconnecting = false;
  /** Aborts the reconnect backoff sleep on close(). */
  private reconnectAbort: AbortController | null = null;
  /** Rejects the in-flight connection attempt (and disposes its deadline); used by close(). */
  private cancelAttempt: ((e: unknown) => void) | null = null;
  private readonly defaultSubmitTimeoutMs?: number;
  private readonly connectTimeoutOpt?: number | (() => number | undefined);
  private readonly headers?: () => Promise<Record<string, string>>;
  private readonly wsImpl?: WebSocketImpl;
  private readonly warn: (msg: string) => void;
  private readonly clock: Clock;
  private readonly random: RandomSource;
  /** Server-granted submission-credit window (seeded by `welcome`). */
  private credits = 0;
  private creditWaiters: CreditWaiter[] = [];

  constructor(opts: FalconTransportOptions) {
    this.url = opts.url;
    this.headers = opts.headers;
    this.wsImpl = opts.WebSocket;
    // Not an instance property: util.inspect(client, { depth: null }) must never print the key.
    if (opts.tls) transportTls.set(this, opts.tls);
    this.warn = opts.warn ?? (() => {});
    this.clock = opts.clock ?? liveClock;
    this.random = opts.random ?? liveRandom;
    this.defaultSubmitTimeoutMs =
      opts.submitTimeoutMs !== undefined && opts.submitTimeoutMs > 0
        ? opts.submitTimeoutMs
        : undefined;
    this.connectTimeoutOpt = opts.connectTimeoutMs;
  }

  /** The handshake bound for this (re)connect attempt; undefined waits indefinitely. */
  private get connectTimeoutMs(): number | undefined {
    const o = this.connectTimeoutOpt;
    const t = typeof o === 'function' ? o() : o;
    return t !== undefined && t > 0 ? t : undefined;
  }

  /** True while the socket is open and has received `welcome`. */
  get isOpen(): boolean {
    return this.open;
  }

  private nextCorr(): number {
    this.corr += 1;
    return this.corr;
  }

  private frameCorr(frameType: string, f: Json): number | null {
    const c = f.corr;
    if (typeof c !== 'number' || !Number.isInteger(c) || c <= 0) {
      this.warn(`dropping malformed Falcon '${frameType}' frame: missing/invalid 'corr'`);
      return null;
    }
    return c;
  }

  private send(frame: Json): boolean {
    if (this.ws && this.open) {
      this.ws.send(encodeFrame(frame));
      return true;
    }
    return false;
  }

  /** Open the connection (idempotent). The first failure rejects; later drops reconnect. */
  async connect(): Promise<void> {
    if (this.closed) throw new Error(`falcon closed: ${this.url}`);
    if (this.open) return;
    if (this.connectPromise) {
      await this.connectPromise;
      if (!this.open) throw new Error(`falcon not connected (closed or unavailable): ${this.url}`);
      return;
    }
    const p = this.openSocket();
    this.connectPromise = p;
    try {
      await p;
    } catch (e) {
      if (this.connectPromise === p) this.connectPromise = null;
      throw e;
    }
  }

  private async createSocket(cancelled: () => boolean = () => false): Promise<WebSocket> {
    // Checked after every await: a timed-out or closed attempt must never initiate a connection.
    const stop = () => {
      if (this.closed || cancelled()) throw new Error(`falcon closed: ${this.url}`);
    };
    const tls = transportTls.get(this);
    if (tls && !canSendHeaders()) {
      // Browsers cannot present client certificates or trust a private CA per socket.
      throw new FalconUnavailableError(
        'custom TLS (mTLS / CA) is not supported by a browser WebSocket'
      );
    }
    stop();
    const WS = this.wsImpl ?? (await (tls ? loadWsWebSocket() : loadWebSocket()));
    stop();
    const headers = this.headers ? await this.headers() : {};
    // close() or the attempt deadline can land while the auth lookup resolves.
    stop();
    if (tls) {
      // `ws` options: TLS material goes to tls.connect, exactly as the REST dispatcher gets it.
      const opts: Record<string, unknown> = { headers };
      if (tls.ca !== undefined) opts.ca = tls.ca;
      if (tls.cert !== undefined) opts.cert = tls.cert;
      if (tls.key !== undefined) opts.key = tls.key;
      if (tls.passphrase !== undefined) opts.passphrase = tls.passphrase;
      return new WS(this.url, opts);
    }
    if (Object.keys(headers).length > 0 && canSendHeaders()) {
      // Accepted by `ws` (options) and by Node's undici WebSocket (WebSocketInit).
      return new WS(this.url, { headers });
    }
    return new WS(this.url);
  }

  private openSocket(): Promise<void> {
    let myCancel: ((e: unknown) => void) | undefined;
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let reachedWelcome = false;
      let connectTimer: { dispose: () => void } | undefined;
      const clearConnectTimer = () => {
        connectTimer?.dispose();
        connectTimer = undefined;
      };
      const settleResolve = () => {
        reachedWelcome = true;
        clearConnectTimer();
        if (!settled) {
          settled = true;
          resolve();
        }
      };
      const settleReject = (e: unknown) => {
        clearConnectTimer();
        if (!settled) {
          settled = true;
          reject(e);
        }
      };
      // close() before a socket exists must still reject this attempt and dispose its deadline.
      myCancel = (e: unknown) => settleReject(e);
      this.cancelAttempt = myCancel;
      // The bound covers the whole attempt: loading the WebSocket implementation and the
      // credential lookup as well as the upgrade and `welcome`. A token request that never
      // answers must fail the attempt like a blackholed upgrade, not stall selection forever.
      const timeoutMs = this.connectTimeoutMs;
      let attemptWs: WebSocket | undefined;
      if (timeoutMs !== undefined) {
        // A liveness bound: it must fire even when the client's clock is pinned.
        const deadline = liveClock.deadline(timeoutMs);
        connectTimer = deadline;
        deadline.signal.addEventListener('abort', () => {
          if (settled) return;
          settleReject(new ConnectTimeoutError(timeoutMs));
          const ws = attemptWs;
          if (!ws || this.ws !== ws) return;
          // De-select before closing so a late `welcome` is ignored.
          this.ws = null;
          try {
            ws.close(4408, 'handshake timeout');
          } catch {
            /* ignore */
          }
        });
      }
      void this.createSocket(() => settled)
        .then((ws) => {
          if (this.closed || settled) {
            // Shut down, or the attempt already timed out while the socket was being created.
            settleReject(new Error(`falcon closed: ${this.url}`));
            // Closing a still-connecting `ws` socket emits 'error' asynchronously: swallow it so
            // it cannot surface as an unhandled error event.
            ws.onerror = () => {};
            try {
              ws.close(this.closed ? 1000 : 4408, this.closed ? 'shutdown' : 'handshake timeout');
            } catch {
              /* ignore */
            }
            return;
          }
          attemptWs = ws;
          this.ws = ws;
          ws.onmessage = (ev: MessageEvent) => {
            if (this.ws !== ws) return;
            const f = decodeFrame(ev.data);
            if (!f) return;
            try {
              this.handle(f, settleResolve);
            } catch (e) {
              if (reachedWelcome) throw e;
              // The handshake failed (e.g. replaying subscriptions threw): de-select this socket
              // and reset the connection state, so the reconnect loop retries instead of
              // believing the link is open.
              this.ws = null;
              this.open = false;
              this.credits = 0;
              this.stopHeartbeat();
              settleReject(e);
              try {
                ws.close(1011, 'handshake failed');
              } catch {
                /* ignore */
              }
            }
          };
          ws.onerror = (ev: unknown) => {
            if (this.ws !== ws) return;
            if (!this.open) settleReject(connectFailure(this.url, ev));
          };
          ws.onclose = () => {
            if (this.ws !== ws) {
              settleReject(new Error(`falcon closed before ready: ${this.url}`));
              return;
            }
            this.open = false;
            this.credits = 0;
            const waiters = this.creditWaiters;
            this.creditWaiters = [];
            for (const w of waiters) w.fail(new Error('falcon closed'));
            this.stopHeartbeat();
            for (const p of this.pending.values()) p.reject(new Error('falcon closed'));
            this.pending.clear();
            for (const a of this.awaits.values()) a.reject(new Error('falcon closed'));
            this.awaits.clear();
            settleReject(new Error(`falcon closed before ready: ${this.url}`));
            // Only an established connection that drops starts the reconnect loop.
            if (!this.closed && reachedWelcome) {
              // A superseded socket must not redial the obsolete endpoint / identity.
              if (this.retiring) this.close();
              else this.beginReconnect();
            }
          };
        })
        .catch((e) => settleReject(e));
    }).finally(() => {
      if (this.cancelAttempt === myCancel) this.cancelAttempt = null;
    });
  }

  private beginReconnect(): void {
    if (this.reconnecting || this.closed) return;
    this.reconnecting = true;
    let settleShared!: () => void;
    this.connectPromise = new Promise<void>((res) => {
      settleShared = res;
    });
    void this.reconnectLoop(settleShared);
  }

  private async reconnectLoop(settleShared: () => void): Promise<void> {
    let attempt = 0;
    const ctl = new AbortController();
    this.reconnectAbort = ctl;
    try {
      while (!this.closed && !this.open && !this.retiring) {
        try {
          await this.clock.sleep(this.backoffDelayMs(attempt), ctl.signal);
        } catch {
          break; // close() aborted the backoff
        }
        attempt += 1;
        if (this.closed || this.open || this.retiring) break;
        try {
          await this.openSocket();
        } catch {
          // Engine still down: back off and retry.
        }
      }
    } finally {
      if (this.reconnectAbort === ctl) this.reconnectAbort = null;
    }
    this.reconnecting = false;
    if (!this.open) this.connectPromise = null;
    settleShared();
  }

  private backoffDelayMs(attempt: number): number {
    return falconReconnectDelayMs(attempt, this.random);
  }

  private handle(f: Json, resolveConnect: () => void): void {
    switch (f.type) {
      case 'welcome': {
        this.open = true;
        this.credits = Number(f.submissionCredits ?? 0);
        const hb = Number(f.heartbeatMs ?? 0);
        this.stopHeartbeat();
        // Server-supplied: clamp so a broken or hostile server cannot make us spin or
        // hold an unbounded timer.
        if (Number.isFinite(hb) && hb > 0) {
          let everyMs = HEARTBEAT_MAX_MS;
          if (hb < HEARTBEAT_MIN_MS) everyMs = HEARTBEAT_MIN_MS;
          else if (hb <= HEARTBEAT_MAX_MS) everyMs = hb;
          this.startHeartbeat(everyMs);
        }
        for (const sub of this.subs.values()) this.sendSubscribe(sub);
        this.releaseCreditWaiters();
        resolveConnect();
        break;
      }
      case 'job': {
        const job = f.job as JobFrame | undefined;
        const missing = malformedJobField(job);
        if (missing || !job) {
          this.warn(`dropping malformed Falcon 'job' frame: missing '${missing}'`);
          break;
        }
        const sub = this.subs.get(job.type);
        if (sub) sub.onJob(job);
        break;
      }
      case 'commandResult': {
        const corr = this.frameCorr('commandResult', f);
        if (corr === null) break;
        const p = this.pending.get(corr);
        if (!p) break;
        this.pending.delete(corr);
        this.closeIfRetiredIdle();
        if (typeof f.status !== 'number' || !Number.isFinite(f.status)) {
          p.reject(new MalformedFrameError('commandResult', "missing numeric 'status'", f));
          break;
        }
        p.resolve({ status: f.status, body: f.body });
        break;
      }
      case 'instanceCompleted': {
        const corr = this.frameCorr('instanceCompleted', f);
        if (corr === null) break;
        const cb = this.awaits.get(corr);
        if (!cb) break;
        this.awaits.delete(corr);
        const rawKey = f.processInstanceKey;
        const key = typeof rawKey === 'number' ? String(rawKey) : rawKey;
        if (typeof key !== 'string' || key.length === 0) {
          cb.reject(
            new MalformedFrameError('instanceCompleted', "missing 'processInstanceKey'", f)
          );
          break;
        }
        cb.resolve({
          processCompleted: Boolean(f.processCompleted),
          variables: f.variables ?? {},
          processInstanceKey: key,
        });
        break;
      }
      case 'submissionCredits': {
        this.credits += Number(f.n ?? 0);
        this.releaseCreditWaiters();
        break;
      }
      // pressure / heartbeat: no client action needed.
    }
  }

  private sendSubscribe(sub: Subscription): void {
    this.send({
      type: 'subscribe',
      jobType: sub.jobType,
      jobCredits: sub.credits,
      worker: sub.worker,
      timeout: sub.timeoutMs,
      fetchVariable: sub.fetchVariables,
      ...(sub.withLease ? { withLease: true } : {}),
    });
  }

  private startHeartbeat(everyMs: number): void {
    const ctl = new AbortController();
    this.heartbeat = ctl;
    void (async () => {
      try {
        while (!ctl.signal.aborted) {
          await this.clock.sleep(everyMs, ctl.signal);
          this.send({ type: 'heartbeat' });
        }
      } catch {
        // aborted
      }
    })();
  }

  private stopHeartbeat(): void {
    this.heartbeat?.abort();
    this.heartbeat = null;
  }

  private acquireCredit(timeoutMs?: number): Promise<void> {
    if (this.credits > 0) {
      this.credits -= 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      let timer: { dispose: () => void } | undefined;
      const waiter: CreditWaiter = {
        grant: () => {
          timer?.dispose();
          this.credits -= 1;
          resolve();
        },
        fail: (e) => {
          timer?.dispose();
          reject(e);
        },
      };
      this.creditWaiters.push(waiter);
      if (timeoutMs !== undefined && timeoutMs > 0) {
        const deadline = liveClock.deadline(timeoutMs);
        timer = deadline;
        deadline.signal.addEventListener('abort', () => {
          const i = this.creditWaiters.indexOf(waiter);
          if (i >= 0) this.creditWaiters.splice(i, 1);
          reject(new SubmissionTimeoutError(timeoutMs));
        });
      }
    });
  }

  private releaseCreditWaiters(): void {
    while (this.credits > 0 && this.creditWaiters.length > 0) {
      this.creditWaiters.shift()?.grant();
    }
  }

  /** Create a process instance over the stream, gated by submission credits. */
  async createInstance(input: {
    processDefinitionId?: string;
    processDefinitionKey?: string;
    variables?: Record<string, unknown>;
    awaitCompletion?: boolean;
    fetchVariables?: string[];
    requestTimeoutMs?: number;
    /** Bound (ms) on waiting for a submission credit; overrides the transport default. */
    submitTimeoutMs?: number;
  }): Promise<{ status: number; body: unknown; completion?: Completion }> {
    await this.connect();
    await this.acquireCredit(input.submitTimeoutMs ?? this.defaultSubmitTimeoutMs);
    const corr = this.nextCorr();
    let completion: Promise<Completion> | null = null;
    if (input.awaitCompletion) {
      completion = new Promise<Completion>((resolve, reject) => {
        this.awaits.set(corr, { resolve, reject });
      });
      completion.catch(() => {});
    }
    let result: { status: number; body: unknown };
    try {
      result = await new Promise<{ status: number; body: unknown }>((resolve, reject) => {
        this.pending.set(corr, { resolve, reject });
        let sent: boolean;
        try {
          sent = this.send({
            type: 'createInstance',
            corr,
            processDefinitionId: input.processDefinitionId ?? null,
            processDefinitionKey: input.processDefinitionKey ?? null,
            variables: input.variables ?? null,
            awaitCompletion: input.awaitCompletion ?? false,
            fetchVariables: input.fetchVariables ?? null,
            requestTimeout: input.requestTimeoutMs ?? null,
          });
        } catch (e) {
          // Nothing reached the wire (e.g. unencodable variables): return the
          // credit so later creates are not starved.
          this.pending.delete(corr);
          this.closeIfRetiredIdle();
          this.credits += 1;
          this.releaseCreditWaiters();
          reject(e);
          return;
        }
        if (!sent) {
          this.pending.delete(corr);
          this.closeIfRetiredIdle();
          reject(new Error('falcon closed'));
        }
      });
    } catch (err) {
      const waiter = this.awaits.get(corr);
      if (waiter) {
        this.awaits.delete(corr);
        waiter.reject(err);
      }
      throw err;
    }
    if (completion && (result.status < 200 || result.status >= 300)) {
      // Rejected: no instance was created, so no instanceCompleted will follow.
      const waiter = this.awaits.get(corr);
      if (waiter) {
        this.awaits.delete(corr);
        waiter.reject(new Error(`createInstance rejected with status ${result.status}`));
      }
      return result;
    }
    const done = completion ? await completion : undefined;
    return { ...result, completion: done };
  }

  /**
   * Subscribe, writing the `subscribe` frame synchronously when the socket is open, so a
   * `jobCredits` frame sent right after it can never reach the server first. While the link is
   * down the subscription is registered and the reconnect's `welcome` replays it.
   */
  subscribeNow(sub: Subscription): void {
    if (this.closed) throw new Error(`falcon closed: ${this.url}`);
    this.subs.set(sub.jobType, sub);
    if (!this.open) return;
    try {
      this.sendSubscribe(sub);
    } catch (e) {
      if (this.subs.get(sub.jobType) === sub) this.subs.delete(sub.jobType);
      throw e;
    }
  }

  /** Subscribe a worker; jobs arrive via `sub.onJob`. */
  async subscribe(sub: Subscription): Promise<void> {
    const wasOpen = this.open;
    if (this.subs.has(sub.jobType)) {
      this.warn(
        `a Falcon subscription for job type '${sub.jobType}' already exists on this client; the newer worker replaces it`
      );
    }
    this.subs.set(sub.jobType, sub);
    try {
      await this.connect();
    } catch (e) {
      if (this.subs.get(sub.jobType) === sub) this.subs.delete(sub.jobType);
      throw e;
    }
    if (this.subs.get(sub.jobType) !== sub) return;
    // When not open before, the `welcome` handler already sent this subscription.
    if (!wasOpen) return;
    try {
      this.sendSubscribe(sub);
    } catch (e) {
      // A failed write must not leave the subscription registered for a later reconnect.
      if (this.subs.get(sub.jobType) === sub) this.subs.delete(sub.jobType);
      throw e;
    }
  }

  /**
   * Re-send a registered subscription's `subscribe` frame. Nano replaces the job type's
   * subscription, resetting its credits to `sub.credits` (used to revoke credits). Returns
   * false when the frame was not written (link down: the reconnect replays it) or `sub` is not
   * the registered subscription.
   */
  resendSubscription(sub: Subscription): boolean {
    if (this.subs.get(sub.jobType) !== sub || !this.open) return false;
    this.sendSubscribe(sub);
    return true;
  }

  unsubscribe(jobType: string, sub?: Subscription): void {
    if (sub && this.subs.get(jobType) !== sub) return;
    this.subs.delete(jobType);
    this.closeIfRetiredIdle();
  }

  /**
   * The configuration (endpoint, OAuth audience, credentials) this socket authenticated with
   * was replaced. Workers still on it drain their in-flight commands; the socket closes as soon
   * as it has no subscription and no pending command, and never reconnects.
   */
  retire(): void {
    this.retiring = true;
    // A link that is down (reconnect loop running) must not redial the obsolete endpoint /
    // identity: nothing is in flight on it, so close it now.
    if (this.reconnecting && !this.open) {
      this.close();
      return;
    }
    this.closeIfRetiredIdle();
  }

  /**
   * Keep this socket open (even once retired) while an activation delivered on it is still
   * being handled, so its complete/fail/error can still be sent. Returns an idempotent release.
   */
  hold(): () => void {
    this.holds++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.holds--;
      this.closeIfRetiredIdle();
    };
  }

  private closeIfRetiredIdle(): void {
    if (!this.retiring || this.closed) return;
    queueMicrotask(() => {
      if (
        this.retiring &&
        !this.closed &&
        this.subs.size === 0 &&
        this.pending.size === 0 &&
        this.holds === 0
      ) {
        this.close();
      }
    });
  }

  /**
   * Send a job command and resolve with Nano's correlated `commandResult`.
   * Returns null when the frame could not be written (link not open), so the
   * command was provably not sent. Rejects when the link drops or no ack arrives
   * within `ackTimeoutMs`: the outcome is then unknown.
   */
  private jobCommand(
    frame: Json,
    ackTimeoutMs: number
  ): Promise<{ status: number; body: unknown }> | null {
    if (!this.open) return null;
    const corr = this.nextCorr();
    let deadline: { dispose: () => void } | undefined;
    const ack = new Promise<{ status: number; body: unknown }>((resolve, reject) => {
      this.pending.set(corr, {
        resolve: (v) => {
          deadline?.dispose();
          resolve(v);
        },
        reject: (e) => {
          deadline?.dispose();
          reject(e);
        },
      });
    });
    let sent: boolean;
    try {
      sent = this.send({ ...frame, corr });
    } catch (e) {
      // Encoding or the socket write threw: drop the entry so it neither leaks nor
      // rejects unobserved on a later disconnect.
      this.pending.delete(corr);
      this.closeIfRetiredIdle();
      throw e;
    }
    if (!sent) {
      this.pending.delete(corr);
      this.closeIfRetiredIdle();
      return null;
    }
    // A liveness bound: it must fire even when the client's clock is pinned.
    const d = liveClock.deadline(ackTimeoutMs);
    deadline = d;
    d.signal.addEventListener('abort', () => {
      const p = this.pending.get(corr);
      if (!p) return;
      this.pending.delete(corr);
      this.closeIfRetiredIdle();
      p.reject(
        new Error(`falcon: no commandResult for '${String(frame.type)}' within ${ackTimeoutMs}ms`)
      );
    });
    return ack;
  }

  completeJob(
    jobKey: string,
    variables?: Record<string, unknown>,
    ackTimeoutMs = ACK_TIMEOUT_MS,
    jobLeaseToken?: string | null
  ) {
    return this.jobCommand(
      { type: 'completeJob', jobKey, variables: variables ?? null, ...leaseField(jobLeaseToken) },
      ackTimeoutMs
    );
  }
  failJob(
    jobKey: string,
    retries?: number,
    errorMessage?: string,
    ackTimeoutMs = ACK_TIMEOUT_MS,
    jobLeaseToken?: string | null
  ) {
    return this.jobCommand(
      {
        type: 'failJob',
        jobKey,
        retries: retries ?? 0,
        errorMessage: errorMessage ?? null,
        ...leaseField(jobLeaseToken),
      },
      ackTimeoutMs
    );
  }
  throwError(
    jobKey: string,
    errorCode: string,
    errorMessage?: string,
    ackTimeoutMs = ACK_TIMEOUT_MS,
    jobLeaseToken?: string | null
  ) {
    return this.jobCommand(
      {
        type: 'throwError',
        jobKey,
        errorCode,
        errorMessage: errorMessage ?? null,
        ...leaseField(jobLeaseToken),
      },
      ackTimeoutMs
    );
  }
  grantCredits(jobType: string, n: number): boolean {
    return this.send({ type: 'jobCredits', jobType, n });
  }

  close(): void {
    this.closed = true;
    this.open = false;
    this.stopHeartbeat();
    this.reconnectAbort?.abort();
    const cancel = this.cancelAttempt;
    this.cancelAttempt = null;
    cancel?.(new Error(`falcon closed: ${this.url}`));
    try {
      this.ws?.close(1000, 'shutdown');
    } catch {
      /* ignore */
    }
  }
}

/**
 * The `jobLeaseToken` field of a job-command frame: present only for a leased activation, so
 * an unleased command (and a server without lease support) never sees the field.
 */
function leaseField(jobLeaseToken: string | null | undefined): Json {
  return jobLeaseToken != null ? { jobLeaseToken } : {};
}

/** Bound on waiting for Nano's `commandResult` to a job command. */
export const ACK_TIMEOUT_MS = 30_000;

/** Bounds applied to the server-supplied heartbeat interval. */
export const HEARTBEAT_MIN_MS = 1_000;
export const HEARTBEAT_MAX_MS = 300_000;

/**
 * A job command that Nano answered with a non-2xx `commandResult`, or whose
 * outcome is unknown (link lost or no ack in time). Carries the same `status` /
 * `outcomeUnknown` fields as the REST client's errors, so the worker applies the
 * same rules (no follow-up command after a possibly applied one).
 */
export class FalconJobCommandError extends Error {
  override name = 'FalconJobCommandError';
  constructor(
    message: string,
    readonly status?: number,
    readonly outcomeUnknown?: boolean,
    readonly body?: unknown,
    /** The REST operation name (`completeJob`, `failJob`, `throwJobError`), for classification. */
    readonly operationId?: string,
    /** The job the command targeted. */
    readonly jobKey?: string
  ) {
    super(message);
  }
}

/** Same key as `JOB_COMMAND_PRIOR_ATTEMPT` in ../retry (Symbol.for: no import into this lazy chunk). */
const JOB_COMMAND_PRIOR_ATTEMPT = Symbol.for(
  '@camunda8/orchestration-cluster-api/jobCommandPriorAttempt'
);

/** Same key as `JOB_LEASE_HANDLE` in ../jobLeaseRegistry (Symbol.for: no import into this lazy chunk). */
const JOB_LEASE_HANDLE = Symbol.for('@camunda8/orchestration-cluster-api/jobLeaseHandle');

/** Per-call options marking the REST send as a retry of a not-applied Falcon attempt. */
function withPriorAttempt(opts: any, prior: unknown): any {
  if (prior === undefined) return opts;
  return {
    ...(opts ?? {}),
    jobCommandRetry: { ...(opts?.jobCommandRetry ?? {}), [JOB_COMMAND_PRIOR_ATTEMPT]: prior },
  };
}

/**
 * A client whose job commands go over Falcon when the request fits the Falcon
 * frame and the socket is open, and over REST otherwise (for example a
 * completion with a `result`, a failure with `retryBackOff`, or while the link
 * is down). A command settles when Nano's correlated `commandResult` arrives,
 * not when the frame is written, so a worker's slot (and the job credit it
 * returns) is held until the engine has acknowledged the command, as on REST:
 *
 * - 2xx: the command resolves.
 * - 429 / 503 (backpressure: not applied): the command is re-sent over REST,
 *   where the client's job-command retry policy applies.
 * - any other 5xx (500, 502, 504, ...): rejects with that status and
 *   `outcomeUnknown: true` (the command may have been applied; never resent).
 * - any other status: rejects with that status (404, 409, ...).
 * - link lost or no ack within 30s: rejects with `outcomeUnknown: true`.
 *
 * Every other member is the client's own.
 */
export function falconCommandClient<C extends object>(
  client: C,
  transport: FalconTransport,
  /** The REST address the socket was selected for; defaults to the client's current one. */
  boundRestAddress?: unknown
): C {
  const rest = client as any;
  // The socket is bound to the endpoint it was opened for; REST calls for its jobs must
  // go to the same server. After a reconfigure to another endpoint, fail instead of misrouting.
  const restAddressOf = (): unknown => rest.getConfig?.()?.restAddress;
  // Exact-address mode changes the REST base path without changing restAddress.
  const exactOf = (): boolean => rest.getConfig?.()?.restAddressExact === true;
  const boundAddress = boundRestAddress !== undefined ? boundRestAddress : restAddressOf();
  const boundExact = exactOf();
  const endpointMoved = () => restAddressOf() !== boundAddress || exactOf() !== boundExact;
  const guardRest =
    (operationId: string, jobKey: unknown, call: () => unknown) => (): Promise<unknown> => {
      if (endpointMoved()) {
        return Promise.reject(
          new FalconJobCommandError(
            `${operationId}: client endpoint changed since this Falcon connection opened; refusing to send the command to a different server`,
            undefined,
            undefined,
            undefined,
            operationId,
            String(jobKey)
          )
        );
      }
      return Promise.resolve(call());
    };
  /**
   * The generated operations read `this._client` only at send time (after any request
   * validation awaits). This view refuses that read once the endpoint changed, so a
   * reconfigure during validation cannot send the command to another server.
   */
  const pinned: any = new Proxy(rest, {
    get(target, prop) {
      if (prop === '_client' && endpointMoved()) {
        throw new Error(
          'falcon: client endpoint changed since this Falcon connection opened; refusing to send the command to a different server'
        );
      }
      return Reflect.get(target, prop, target);
    },
  });
  /**
   * A 2xx Falcon acknowledgement settles the activation exactly like a REST one: release the
   * activation handle the call carries, and a completion permanently removes the job (clears
   * an unknown-outcome timeout update's uncertainty for the key). Structural access only: the
   * registry class is not imported into this lazy chunk.
   */
  const settleLease = (
    operationId: 'completeJob' | 'failJob' | 'throwJobError',
    jobKey: string,
    opts: any,
    issuingRegistry: any
  ): void => {
    try {
      const handle = opts?.jobCommandRetry?.[JOB_LEASE_HANDLE];
      const reg =
        handle && typeof handle.registry?.release === 'function'
          ? handle.registry
          : issuingRegistry;
      if (operationId === 'completeJob' && typeof reg?.confirmRemoved === 'function')
        reg.confirmRemoved(jobKey);
      if (handle && typeof handle.registry?.release === 'function') handle.registry.release(handle);
    } catch {
      /* bookkeeping must never fail an acknowledged command */
    }
  };
  const settle = async (
    operationId: 'completeJob' | 'failJob' | 'throwJobError',
    jobKey: string,
    ack: Promise<{ status: number; body: unknown }>,
    viaRest: (prior?: unknown) => Promise<unknown>,
    opts?: any
  ): Promise<unknown> => {
    // The registry the command was issued under, read before awaiting the acknowledgement:
    // a reconfigure while it is pending must not settle bookkeeping in the new registry.
    // A handle-less command on an adapter whose endpoint moved went to the OLD cluster: the
    // current registry belongs to another cluster, so no handle-less bookkeeping applies.
    const issuingRegistry = endpointMoved() ? undefined : rest._leaseRegistry;
    let res: { status: number; body: unknown };
    try {
      res = await ack;
    } catch (e) {
      throw new FalconJobCommandError(
        `${operationId}: outcome unknown (${(e as Error)?.message ?? String(e)})`,
        undefined,
        true,
        undefined,
        operationId,
        jobKey
      );
    }
    if (res.status >= 200 && res.status < 300) {
      settleLease(operationId, jobKey, opts, issuingRegistry);
      return undefined;
    }
    if (res.status === 429 || res.status === 503) {
      // The Falcon send was the first attempt (not applied): the REST resend is a retry, so
      // the lease fence and the stale-deadline guard apply to it, including at its send.
      return viaRest(
        new FalconJobCommandError(
          `${operationId}: not applied (status ${res.status})`,
          res.status,
          undefined,
          res.body,
          operationId,
          jobKey
        )
      );
    }
    // Any other 5xx (502, 504 "peer request timed out", ...) means the command may have
    // been applied: the outcome is unknown, so it is never resent and the worker sends no
    // follow-up failJob (issue #727, rule 2).
    const unknown = res.status >= 500 ? true : undefined;
    throw new FalconJobCommandError(
      unknown
        ? `${operationId}: outcome unknown (status ${res.status})`
        : `${operationId} rejected with status ${res.status}`,
      res.status,
      unknown,
      res.body,
      operationId,
      jobKey
    );
  };
  /**
   * Fields Falcon frames cannot carry stay in `extra`, so such a request goes over REST
   * intact (as does every command while request validation is enabled). The activation fence
   * `jobLeaseToken` is carried by the completeJob/failJob/throwError frames, so it is not one
   * of them.
   */
  const unsupported = (extra: Record<string, unknown>): boolean => {
    // Request validation runs inside the generated REST operations; Falcon frames would skip
    // it, so with validation enabled every command goes over REST (fail closed on unknown).
    const req = rest._validation?.settings?.req;
    if (req !== undefined && req !== 'none') return true;
    const { jobLeaseToken, ...others } = extra;
    // A token Falcon cannot encode as a string fence goes over REST, as sent.
    if (jobLeaseToken != null && typeof jobLeaseToken !== 'string') return true;
    return Object.keys(others).length > 0;
  };
  const leaseOf = (extra: Record<string, unknown>): string | undefined =>
    typeof extra.jobLeaseToken === 'string' ? extra.jobLeaseToken : undefined;
  const commands: Record<string, (req: any, opts?: any) => unknown> = {
    completeJob: (req, opts) => {
      const viaRest = (prior?: unknown) =>
        guardRest('completeJob', req?.jobKey, () =>
          rest.completeJob.call(pinned, req, withPriorAttempt(opts, prior))
        )();
      const { jobKey, variables, ...extra } = req ?? {};
      const ack =
        !unsupported(extra) &&
        transport.completeJob(String(jobKey), variables ?? undefined, undefined, leaseOf(extra));
      return ack ? settle('completeJob', String(jobKey), ack, viaRest, opts) : viaRest();
    },
    failJob: (req, opts) => {
      const viaRest = (prior?: unknown) =>
        guardRest('failJob', req?.jobKey, () =>
          rest.failJob.call(pinned, req, withPriorAttempt(opts, prior))
        )();
      const { jobKey, retries, errorMessage, ...extra } = req ?? {};
      const ack =
        !unsupported(extra) &&
        transport.failJob(String(jobKey), retries, errorMessage, undefined, leaseOf(extra));
      return ack ? settle('failJob', String(jobKey), ack, viaRest, opts) : viaRest();
    },
    throwJobError: (req, opts) => {
      const viaRest = (prior?: unknown) =>
        guardRest('throwJobError', req?.jobKey, () =>
          rest.throwJobError.call(pinned, req, withPriorAttempt(opts, prior))
        )();
      const { jobKey, errorCode, errorMessage, ...extra } = req ?? {};
      const ack =
        !unsupported(extra) &&
        transport.throwError(String(jobKey), errorCode, errorMessage, undefined, leaseOf(extra));
      return ack ? settle('throwJobError', String(jobKey), ack, viaRest, opts) : viaRest();
    },
    // Other job actions on this socket's jobs (cancelWorkflow, modifyJobTimeout, modifyRetries)
    // also address keys that belong to the bound server.
    cancelProcessInstance: (req, opts) =>
      guardRest('cancelProcessInstance', req?.processInstanceKey, () =>
        rest.cancelProcessInstance.call(pinned, req, opts)
      )(),
    updateJob: (req, opts) =>
      guardRest('updateJob', req?.jobKey, () => rest.updateJob.call(pinned, req, opts))(),
  };
  return new Proxy(client, {
    get(target, prop) {
      if (typeof prop === 'string' && prop in commands) return commands[prop];
      const v = Reflect.get(target, prop, target);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}

/** Identity fields a job frame needs before it is dispatched; returns the first missing one. */
export function malformedJobField(job: unknown): string | undefined {
  if (!job || typeof job !== 'object') return 'job';
  const j = job as Record<string, unknown>;
  for (const k of ['jobKey', 'type', 'processInstanceKey']) {
    const v = j[k];
    if (typeof v !== 'string' || v.length === 0) return `job.${k}`;
  }
  return undefined;
}

/**
 * The upgrade failure for a socket `error` event. The `ws` package reports a rejected upgrade as
 * "Unexpected server response: <status>"; a 401/403 there is an authentication rejection a retry
 * cannot fix, so it gets the name `FalconAuthRejectedError` (classified fatal by the selection).
 * Runtimes that hide the upgrade status (browsers, Node's built-in undici WebSocket) yield a
 * generic failure, which is retried.
 */
export function connectFailure(url: string, ev: unknown): Error {
  const e = ev as { message?: unknown; error?: { message?: unknown } } | null | undefined;
  const detail = [e?.message, e?.error?.message].find((m) => typeof m === 'string') as
    | string
    | undefined;
  const status = detail ? /Unexpected server response: (\d{3})/.exec(detail)?.[1] : undefined;
  if (status === '401' || status === '403') {
    const err = new Error(`falcon authentication rejected (HTTP ${status}): ${url}`) as Error & {
      status?: number;
    };
    err.name = 'FalconAuthRejectedError';
    err.status = Number(status);
    return err;
  }
  return new Error(`falcon connect failed: ${url}${detail ? ` (${detail})` : ''}`);
}
