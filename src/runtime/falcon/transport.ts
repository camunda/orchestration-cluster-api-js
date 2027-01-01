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
import {
  type CommandSettle,
  countsAsCompleted,
  DEFAULT_LINK_BASE_MS,
  DEFAULT_LINK_CAP_MS,
  DEFAULT_LINK_MAX_FAILURES,
  DEFAULT_LINK_MIN_UP_MS,
  DEFAULT_LINK_REPROBE_MS,
  elapsedMs,
  type FalconFrame,
  type FalconLinkState,
  type FrameRoute,
  type LinkEvent,
  type LinkOutput,
  linkStep,
  makeCommandSettle,
  makeFalconLink,
  mapFrame,
  mayRetry,
  maySend,
  restResendSafe,
  type SettleKind,
  type SignalClass,
  settleOnLinkLoss,
  settleStep,
  toGateMs,
} from '../contractKernel';
import { liveRandom, type RandomSource } from '../random';
import {
  ConnectTimeoutError,
  FalconLinkLostError,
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
 * object with a string `type`: a protocol error, never guessed at.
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
  /**
   * Tenants whose jobs this subscription receives (REST `activateJobs` `tenantIds`). Read on
   * every (re)subscribe, so a reconnect replays the current set. Omitted when undefined.
   */
  tenantIds?: string[];
  /** Tenant-scoping strategy (REST `activateJobs` `tenantFilter`). Omitted when undefined. */
  tenantFilter?: 'PROVIDED' | 'ASSIGNED';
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
  /** Receives each frame's outcome with its call class, for the client's gate to route. */
  onOutcome?: (cls: SignalClass, status: number) => void;
}

interface Pending {
  /** What its `commandResult` answers. */
  frame: 'commandResult' | 'createResult';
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

/**
 * Falcon link supervisor defaults (Ada decision `falcon.reconnect-backoff`): a lost link
 * reconnects after an equal-jitter backoff doubling from 250 ms to a 30 s cap, gives up after
 * 6 failed reconnects, re-probes every 30 s after giving up, and resets the backoff once a link
 * has stayed up for 5 s. The transport's reconnect loop runs on {@link linkStep}.
 */
export const FALCON_LINK_DEFAULTS = {
  baseMs: DEFAULT_LINK_BASE_MS,
  capMs: DEFAULT_LINK_CAP_MS,
  maxFailures: DEFAULT_LINK_MAX_FAILURES,
  reprobeMs: DEFAULT_LINK_REPROBE_MS,
  minUpMs: DEFAULT_LINK_MIN_UP_MS,
} as const;

/** A draw in the kernel's wait window `[minMs, maxMs]`. */
export function falconLinkWaitMs(minMs: number, maxMs: number, random: RandomSource): number {
  if (maxMs <= minMs) return minMs;
  return Math.min(maxMs, minMs + Math.floor(random.next() * (maxMs - minMs + 1)));
}

/** A credit count from the wire: a non-negative safe integer, never coerced. */
function isCreditCount(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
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
  /** Link supervisor state (contract kernel `falconLink`). */
  private link: FalconLinkState;
  /** Aborts the reconnect backoff sleep on close(). */
  private reconnectAbort: AbortController | null = null;
  /** Rejects the in-flight connection attempt (and disposes its deadline); used by close(). */
  private cancelAttempt: ((e: unknown) => void) | null = null;
  private readonly defaultSubmitTimeoutMs?: number;
  private readonly connectTimeoutOpt?: number | (() => number | undefined);
  private readonly headers?: () => Promise<Record<string, string>>;
  private readonly wsImpl?: WebSocketImpl;
  private readonly warn: (msg: string) => void;
  private readonly onOutcome?: (cls: SignalClass, status: number) => void;
  /** Runs the current socket's close handling now (a protocol error ends the link). */
  private linkDown: (() => void) | null = null;
  private readonly clock: Clock;
  private readonly random: RandomSource;
  /** Server-granted submission-credit window (seeded by `welcome`). */
  private credits = 0;
  private creditWaiters: CreditWaiter[] = [];

  constructor(opts: FalconTransportOptions) {
    this.url = opts.url;
    this.headers = opts.headers;
    this.wsImpl = opts.WebSocket;
    this.onOutcome = opts.onOutcome;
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
    this.link = makeFalconLink({ ...FALCON_LINK_DEFAULTS, nowMs: this.clock.now() });
  }

  /** Feed one event to the link kernel at `nowMs` (default: the clock). */
  private linkEvent(event: LinkEvent, nowMs: number = this.clock.now()): LinkOutput {
    const r = linkStep(this.link, event, nowMs);
    this.link = r.state;
    return r.output;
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
      this.protocolError(`malformed '${frameType}' frame: missing/invalid 'corr'`);
      return null;
    }
    return c;
  }

  /** Route one inbound frame through the kernel and report its outcome to the client's gate. */
  private routeFrame(frame: FalconFrame, status: number): FrameRoute {
    const route = mapFrame(frame, status);
    // A superseded socket's outcomes say nothing about the endpoint now in use.
    if (!route.loseLink && !this.retiring) this.onOutcome?.(route.class, route.status);
    return route;
  }

  /**
   * A frame that cannot be trusted: the kernel ends the link. Everything in flight on it is
   * failed at once, without waiting for the peer to finish the close handshake.
   */
  private protocolError(detail: string): void {
    if (!this.routeFrame('protocolError', 0).loseLink) return;
    this.warn(`falcon: closing the link after a protocol error: ${detail}`);
    const ws = this.ws;
    const down = this.linkDown;
    this.linkDown = null;
    down?.();
    try {
      ws?.close(4400, 'protocol error');
    } catch {
      /* ignore */
    }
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
    // The success event is applied synchronously on `welcome`, so a close delivered right after
    // it is applied after it (delivery order), never before.
    const p = this.openSocket('probeOk');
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

  private openSocket(onWelcome?: LinkEvent): Promise<void> {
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
        if (!reachedWelcome && onWelcome) this.linkEvent(onWelcome);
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
            if (!f) {
              this.protocolError('undecodable frame');
              return;
            }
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
          const onDown = () => {
            if (this.ws !== ws) {
              settleReject(new Error(`falcon closed before ready: ${this.url}`));
              return;
            }
            // Once per socket: a late close event of this one must not disturb its successor.
            this.ws = null;
            this.linkDown = null;
            this.open = false;
            this.credits = 0;
            const waiters = this.creditWaiters;
            this.creditWaiters = [];
            for (const w of waiters) w.fail(new Error('falcon closed'));
            this.stopHeartbeat();
            for (const p of this.pending.values()) p.reject(new FalconLinkLostError());
            this.pending.clear();
            for (const a of this.awaits.values()) a.reject(new FalconLinkLostError());
            this.awaits.clear();
            settleReject(new Error(`falcon closed before ready: ${this.url}`));
            // Only an established connection that drops starts the reconnect loop.
            if (!this.closed && reachedWelcome) {
              // A superseded socket must not redial the obsolete endpoint / identity.
              if (this.retiring) this.close();
              else this.beginReconnect();
            }
          };
          this.linkDown = onDown;
          ws.onclose = onDown;
        })
        .catch((e) => settleReject(e));
    }).finally(() => {
      if (this.cancelAttempt === myCancel) this.cancelAttempt = null;
    });
  }

  private beginReconnect(): void {
    if (this.closed) return;
    // A link that stayed up for minUpMs proved stable: its backoff starts over.
    this.linkEvent('tick');
    // Recorded even while a reconnect loop is active: a socket that closes right after its
    // `welcome` must leave the kernel down so the running loop redials.
    this.linkEvent('linkLost');
    if (this.reconnecting) return;
    this.reconnecting = true;
    let settleShared!: () => void;
    this.connectPromise = new Promise<void>((res) => {
      settleShared = res;
    });
    void this.reconnectLoop(settleShared);
  }

  /**
   * Wait out the link kernel's current window, then tick it until it dials. The tick time is
   * at least the time slept, so a clock whose `now()` does not follow `sleep()` still advances.
   * Returns false when close() aborted the wait or the link will never dial again.
   */
  private async waitForDial(signal: AbortSignal): Promise<boolean> {
    for (;;) {
      const l = this.link;
      if (l.phase === 'restOnly' && (!l.supported || l.reprobeMs === 0)) return false;
      const waitMs = falconLinkWaitMs(l.waitMinMs, l.waitMaxMs, this.random);
      try {
        await this.clock.sleep(waitMs, signal);
      } catch {
        return false; // close() aborted the backoff
      }
      if (this.closed || this.open || this.retiring) return false;
      const now = toGateMs(this.clock.now());
      const tickAt = elapsedMs(now, l.sinceMs) >= waitMs ? now : l.sinceMs + waitMs;
      if (this.linkEvent('tick', tickAt).action === 'dial') return true;
    }
  }

  private async reconnectLoop(settleShared: () => void): Promise<void> {
    const ctl = new AbortController();
    this.reconnectAbort = ctl;
    try {
      while (!this.closed && !this.open && !this.retiring) {
        if (!(await this.waitForDial(ctl.signal))) break;
        const probing = this.link.phase === 'probing';
        try {
          await this.openSocket(probing ? 'probeOk' : 'reconnectOk');
        } catch {
          // Engine still down: back off and retry, or give up and re-probe later.
          const out = this.linkEvent(probing ? 'probeRejected' : 'reconnectFailed');
          if (out.logGiveUp) {
            this.warn(
              `falcon.reconnect: giving up after ${this.link.maxFailures} failed reconnects to ${this.url}; ` +
                (this.link.reprobeMs > 0
                  ? `re-probing every ${this.link.reprobeMs} ms`
                  : 'not re-probing')
            );
          }
        }
      }
    } finally {
      if (this.reconnectAbort === ctl) this.reconnectAbort = null;
    }
    this.reconnecting = false;
    if (!this.open) this.connectPromise = null;
    settleShared();
  }

  private handle(f: Json, resolveConnect: () => void): void {
    switch (f.type) {
      case 'welcome': {
        const credits = f.submissionCredits ?? 0;
        if (!isCreditCount(credits)) {
          this.protocolError("malformed 'welcome' frame: invalid 'submissionCredits'");
          break;
        }
        this.open = true;
        this.credits = credits;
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
          this.protocolError(`malformed 'job' frame: missing '${missing}'`);
          break;
        }
        this.routeFrame('activationResponse', 200);
        const sub = this.subs.get(job.type);
        if (sub) sub.onJob(job);
        break;
      }
      case 'commandResult': {
        const corr = this.frameCorr('commandResult', f);
        if (corr === null) break;
        const p = this.pending.get(corr);
        this.pending.delete(corr);
        // Checked before an unmatched (late) result is ignored: the frame is untrustworthy
        // whether or not anything still waits for it.
        if (typeof f.status !== 'number' || !Number.isFinite(f.status)) {
          p?.reject(new MalformedFrameError('commandResult', "missing numeric 'status'", f));
          this.protocolError("malformed 'commandResult' frame: missing numeric 'status'");
          break;
        }
        if (!p) break;
        this.closeIfRetiredIdle();
        this.routeFrame(p.frame, f.status);
        p.resolve({ status: f.status, body: f.body });
        break;
      }
      case 'instanceCompleted': {
        const corr = this.frameCorr('instanceCompleted', f);
        if (corr === null) break;
        const cb = this.awaits.get(corr);
        this.awaits.delete(corr);
        const rawKey = f.processInstanceKey;
        const key = typeof rawKey === 'number' ? String(rawKey) : rawKey;
        if (typeof key !== 'string' || key.length === 0) {
          cb?.reject(
            new MalformedFrameError('instanceCompleted', "missing 'processInstanceKey'", f)
          );
          this.protocolError("malformed 'instanceCompleted' frame: missing 'processInstanceKey'");
          break;
        }
        cb?.resolve({
          processCompleted: Boolean(f.processCompleted),
          variables: f.variables ?? {},
          processInstanceKey: key,
        });
        break;
      }
      case 'submissionCredits': {
        if (!isCreditCount(f.n)) {
          this.protocolError("malformed 'submissionCredits' frame: missing/invalid 'n'");
          break;
        }
        this.credits += f.n;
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
      ...(sub.tenantIds && sub.tenantIds.length > 0 ? { tenantIds: [...sub.tenantIds] } : {}),
      ...(sub.tenantFilter ? { tenantFilter: sub.tenantFilter } : {}),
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
        this.pending.set(corr, { frame: 'createResult', resolve, reject });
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
        frame: 'commandResult',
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
    jobLeaseToken?: string | null,
    fields: CompleteJobFields = {}
  ) {
    return this.jobCommand(
      {
        type: 'completeJob',
        jobKey,
        variables: variables ?? null,
        ...leaseField(jobLeaseToken),
        ...definedFields(fields),
      },
      ackTimeoutMs
    );
  }
  failJob(
    jobKey: string,
    retries?: number,
    errorMessage?: string,
    ackTimeoutMs = ACK_TIMEOUT_MS,
    jobLeaseToken?: string | null,
    fields: FailJobFields = {}
  ) {
    return this.jobCommand(
      {
        type: 'failJob',
        jobKey,
        retries: retries ?? 0,
        errorMessage: errorMessage ?? null,
        ...leaseField(jobLeaseToken),
        ...definedFields(fields),
      },
      ackTimeoutMs
    );
  }
  throwError(
    jobKey: string,
    errorCode: string,
    errorMessage?: string,
    ackTimeoutMs = ACK_TIMEOUT_MS,
    jobLeaseToken?: string | null,
    fields: ThrowErrorFields = {}
  ) {
    return this.jobCommand(
      {
        type: 'throwError',
        jobKey,
        errorCode,
        errorMessage: errorMessage ?? null,
        ...leaseField(jobLeaseToken),
        ...definedFields(fields),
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

/** Optional fields of a `completeJob` frame (Nano `ClientFrame::CompleteJob`). */
export interface CompleteJobFields {
  /** Engine `AdHocJobResult` wire shape (snake_case); see {@link mapJobResult}. */
  adhocResult?: Json;
  /** Engine `TaskListenerJobResult` wire shape (snake_case); see {@link mapJobResult}. */
  taskResult?: Json;
  businessId?: string;
}
/** Optional fields of a `failJob` frame (Nano `ClientFrame::FailJob`). */
export interface FailJobFields {
  retryBackOff?: number;
  variables?: Record<string, unknown>;
}
/** Optional fields of a `throwError` frame (Nano `ClientFrame::ThrowError`). */
export interface ThrowErrorFields {
  variables?: Record<string, unknown>;
}

/** Drop undefined fields, so an ordinary command frame stays byte-identical. */
function definedFields(fields: object): Json {
  const out: Json = {};
  for (const [k, v] of Object.entries(fields)) if (v !== undefined) out[k] = v;
  return out;
}

/** Marker for a value Falcon frames cannot encode: the command goes over REST, as sent. */
const UNMAPPED = Symbol('unmapped');
type Mapped<T> = T | typeof UNMAPPED;

/**
 * A plain JSON object: prototype `Object.prototype` or `null`, and no `toJSON()` (a `Date` or a
 * class instance would serialize differently over REST, so it is left UNMAPPED for REST).
 */
const isPlainObject = (v: unknown): v is Record<string, unknown> => {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) return false;
  return typeof (v as { toJSON?: unknown }).toJSON !== 'function';
};

/**
 * A plain JSON array: prototype `Array.prototype` and no `toJSON()` (own or inherited), so it
 * serializes over REST exactly as its elements; anything else is left UNMAPPED for REST.
 */
const isPlainArray = (v: unknown): v is unknown[] =>
  Array.isArray(v) &&
  Object.getPrototypeOf(v) === Array.prototype &&
  typeof (v as { toJSON?: unknown }).toJSON !== 'function';

/** A plain array of strings, read by index (holes and overridden iterators fail closed). */
const isStringArray = (v: unknown): v is string[] => {
  if (!isPlainArray(v)) return false;
  for (let i = 0; i < v.length; i++) if (typeof v[i] !== 'string') return false;
  return true;
};

/** Signed 32-bit integer (the engine's `i32`). */
const isInt32 = (v: unknown): boolean =>
  Number.isInteger(v) && (v as number) >= -2147483648 && (v as number) <= 2147483647;

/** Only the listed keys may be present; returns false when any other key is. */
const onlyKeys = (o: Record<string, unknown>, allowed: readonly string[]): boolean =>
  Object.keys(o).every((k) => allowed.includes(k));

/**
 * A JSON value in the engine's externally tagged `Value` encoding (`"Null"`, `{"Bool":b}`,
 * `{"Int":n}`, `{"Double":x}`, `{"Str":s}`, `{"List":[...]}`, `{"Map":{...}}`), which the
 * ad-hoc `activate_elements[].variables` of a `completeJob` frame carry.
 */
export function toEngineValue(v: unknown, seen: Set<object> = new Set()): Mapped<Json | string> {
  if (v === null) return 'Null';
  if (typeof v === 'boolean') return { Bool: v };
  if (typeof v === 'string') return { Str: v };
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return UNMAPPED;
    if (Number.isInteger(v)) return Number.isSafeInteger(v) ? { Int: v } : UNMAPPED;
    return { Double: v };
  }
  if (Array.isArray(v)) {
    if (!isPlainArray(v) || seen.has(v)) return UNMAPPED;
    seen.add(v);
    const list: unknown[] = [];
    // By index, as JSON.stringify reads it (an overridden iterator must not change the value).
    for (let i = 0; i < v.length; i++) {
      const m = toEngineValue(v[i], seen);
      if (m === UNMAPPED) return UNMAPPED;
      list.push(m);
    }
    seen.delete(v);
    return { List: list };
  }
  if (isPlainObject(v)) {
    // Prototype-free, so a variable named `__proto__` stays an own key.
    if (seen.has(v)) return UNMAPPED;
    seen.add(v);
    const map: Json = Object.create(null);
    for (const [k, item] of Object.entries(v)) {
      const m = toEngineValue(item, seen);
      if (m === UNMAPPED) return UNMAPPED;
      map[k] = m;
    }
    seen.delete(v);
    return { Map: map };
  }
  return UNMAPPED;
}

/**
 * Map the REST `JobResult` union onto the `completeJob` frame fields Nano deserializes:
 * `type: 'userTask'` → `taskResult` (engine `TaskListenerJobResult`), `type: 'adHocSubProcess'`
 * → `adhocResult` (engine `AdHocJobResult`). Both engine shapes are snake_case and ignore the
 * REST camelCase names, so every field is renamed here. A result with a field or value these
 * shapes cannot carry returns `UNMAPPED`, and the command goes over REST intact.
 */
function safeMapJobResult(result: unknown): Mapped<CompleteJobFields> {
  try {
    return mapJobResult(result);
  } catch {
    return UNMAPPED;
  }
}

export function mapJobResult(result: unknown): Mapped<CompleteJobFields> {
  if (result === undefined || result === null) return {};
  if (!isPlainObject(result)) return UNMAPPED;
  if (result.type === 'userTask') {
    if (!onlyKeys(result, ['type', 'denied', 'deniedReason', 'corrections'])) return UNMAPPED;
    const out: Json = {};
    if (result.denied != null) {
      if (typeof result.denied !== 'boolean') return UNMAPPED;
      out.denied = result.denied;
    }
    if (result.deniedReason != null) {
      if (typeof result.deniedReason !== 'string') return UNMAPPED;
      out.denied_reason = result.deniedReason;
    }
    if (result.corrections != null) {
      const c = result.corrections;
      if (!isPlainObject(c)) return UNMAPPED;
      const names: Record<string, string> = {
        assignee: 'assignee',
        dueDate: 'due_date',
        followUpDate: 'follow_up_date',
        candidateUsers: 'candidate_users',
        candidateGroups: 'candidate_groups',
        priority: 'priority',
      };
      if (!onlyKeys(c, Object.keys(names))) return UNMAPPED;
      const corrections: Json = {};
      for (const [k, v] of Object.entries(c)) {
        if (v == null) continue;
        const ok =
          k === 'priority'
            ? isInt32(v)
            : k === 'candidateUsers' || k === 'candidateGroups'
              ? isStringArray(v)
              : typeof v === 'string';
        if (!ok) return UNMAPPED;
        // Copy by index (as JSON.stringify reads it), never through an overridable iterator.
        corrections[names[k]] = isPlainArray(v)
          ? Array.from({ length: v.length }, (_, i) => v[i])
          : v;
      }
      out.corrections = corrections;
    }
    return { taskResult: out };
  }
  if (result.type === 'adHocSubProcess') {
    if (
      !onlyKeys(result, [
        'type',
        'activateElements',
        'isCompletionConditionFulfilled',
        'isCancelRemainingInstances',
      ])
    )
      return UNMAPPED;
    const out: Json = {};
    if (result.activateElements != null) {
      if (!isPlainArray(result.activateElements)) return UNMAPPED;
      const elements: Json[] = [];
      // By index, as JSON.stringify reads it (an overridden iterator must not change the value).
      for (let i = 0; i < result.activateElements.length; i++) {
        const el = result.activateElements[i];
        if (!isPlainObject(el) || !onlyKeys(el, ['elementId', 'variables'])) return UNMAPPED;
        // The engine requires `element_id`; REST validates it, so let REST answer.
        if (typeof el.elementId !== 'string') return UNMAPPED;
        const element: Json = { element_id: el.elementId };
        if (el.variables != null) {
          if (!isPlainObject(el.variables)) return UNMAPPED;
          const vars = toEngineValue(el.variables);
          if (vars === UNMAPPED) return UNMAPPED;
          element.variables = (vars as { Map: Json }).Map;
        }
        elements.push(element);
      }
      out.activate_elements = elements;
    }
    for (const [rest, wire] of [
      ['isCompletionConditionFulfilled', 'completion_condition_fulfilled'],
      ['isCancelRemainingInstances', 'cancel_remaining_instances'],
    ] as const) {
      const v = result[rest];
      if (v == null) continue;
      if (typeof v !== 'boolean') return UNMAPPED;
      out[wire] = v;
    }
    return { adhocResult: out };
  }
  return UNMAPPED;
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

/** Same key as `JOB_COMMAND_NO_ACK_PROBE` in ../retry (Symbol.for: no import into this lazy chunk). */
const JOB_COMMAND_NO_ACK_PROBE = Symbol.for(
  '@camunda8/orchestration-cluster-api/jobCommandNoAckProbe'
);

const SETTLE_KIND = {
  completeJob: 'complete',
  failJob: 'fail',
  throwJobError: 'throw',
} as const satisfies Record<string, SettleKind>;

/** Same key as `JOB_LEASE_HANDLE` in ../jobLeaseRegistry (Symbol.for: no import into this lazy chunk). */
const JOB_LEASE_HANDLE = Symbol.for('@camunda8/orchestration-cluster-api/jobLeaseHandle');

/**
 * A shallow copy of caller-owned per-call options (and their `jobCommandRetry` bag, symbol
 * keys included) taken when the command is invoked: mutating them while a Falcon ack is
 * pending must not change the activation the acknowledgement handling or the REST resend uses.
 */
function snapshotOpts(opts: any): any {
  if (opts == null || typeof opts !== 'object') return opts;
  const r = opts.jobCommandRetry;
  return r != null && typeof r === 'object' ? { ...opts, jobCommandRetry: { ...r } } : { ...opts };
}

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
 * - any other 4xx: rejects with that status (404, 409, ...).
 * - anything else (500, 502, 504, ...): rejects with that status and
 *   `outcomeUnknown: true` (the command may have been applied; never resent).
 * - no ack within 30s: rejects with `outcomeUnknown: true`.
 * - link lost: rejects with `outcomeUnknown: true`. With `retryUnknownOutcome` on, a
 *   complete or fail (`restResendSafe`) is re-sent over REST instead; its first outcome stays
 *   unknown, so it is never counted as a confirmed completion.
 *
 * The contract kernel decides each case (`mapFrame`, `settleStep`, `settleOnLinkLoss`).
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
    handle: any,
    issuingRegistry: any
  ): void => {
    try {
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
    /** Absent when nothing was written: the frame cannot carry the command, or the link is down. */
    ack: Promise<{ status: number; body: unknown }> | null | undefined | false,
    viaRest: (prior?: unknown) => Promise<unknown>,
    opts?: any
  ): Promise<unknown> => {
    let cmd: CommandSettle = makeCommandSettle('falcon', ACK_TIMEOUT_MS);
    // Never written: the kernel moves the pending command to REST.
    if (!ack) {
      cmd = settleOnLinkLoss(cmd).state;
      if (!maySend(cmd)) throw new Error(`${operationId}: the command may not be sent`);
      return viaRest();
    }
    cmd = settleStep(cmd, 'send').state;
    // The registry the command was issued under, read before awaiting the acknowledgement:
    // a reconfigure while it is pending must not settle bookkeeping in the new registry.
    // A handle-less command on an adapter whose endpoint moved went to the OLD cluster: the
    // current registry belongs to another cluster, so no handle-less bookkeeping applies.
    const issuingRegistry = endpointMoved() ? undefined : rest._leaseRegistry;
    // Snapshot the activation handle too: the retry options are caller-owned, and a handle
    // swapped in while the acknowledgement is pending must not be settled in its place.
    const issuingHandle = opts?.jobCommandRetry?.[JOB_LEASE_HANDLE];
    let res: { status: number; body: unknown };
    try {
      res = await ack;
    } catch (e) {
      const unknown = new FalconJobCommandError(
        `${operationId}: outcome unknown (${(e as Error)?.message ?? String(e)})`,
        undefined,
        true,
        undefined,
        operationId,
        jobKey
      );
      // No ack in time is final. A lost link may be followed by one REST resend, opted into.
      const linkLost = e instanceof FalconLinkLostError || e instanceof MalformedFrameError;
      if (
        !linkLost ||
        settleOnLinkLoss(cmd).state.phase !== 'unknown' ||
        rest.getConfig?.()?.retryUnknownOutcome !== true ||
        !restResendSafe(SETTLE_KIND[operationId], jobKey !== '')
      ) {
        throw unknown;
      }
      let result: unknown;
      try {
        result = await viaRest(unknown);
      } catch (restError) {
        // However the resend failed (e.g. refused because the endpoint changed), the first
        // send may still have landed: its uncertainty outlives the handoff.
        if ((restError as any)?.outcomeUnknown === true) throw restError;
        unknown.message += `; REST resend failed: ${(restError as Error)?.message ?? String(restError)}`;
        unknown.cause = restError;
        throw unknown;
      }
      opts?.jobCommandRetry?.[JOB_COMMAND_NO_ACK_PROBE]?.();
      return result;
    }
    const route = mapFrame('commandResult', res.status);
    if (route.settle) cmd = settleStep(cmd, route.settle).state;
    if (countsAsCompleted(cmd)) {
      settleLease(operationId, jobKey, issuingHandle, issuingRegistry);
      return undefined;
    }
    if (route.fallback && mayRetry(cmd)) {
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
    // An unknown phase (502, 504 "peer request timed out", ...) means the command may have
    // been applied: the outcome is unknown, so it is never resent and the worker sends no
    // follow-up failJob (issue #727, rule 2).
    const unknown = cmd.phase === 'unknown' ? true : undefined;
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
   * intact (as does every command while request validation is enabled). Each command first
   * takes out the fields its frame carries (the activation fence `jobLeaseToken` among them),
   * so only genuinely unmapped fields remain here.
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
  /** A `variables` map a frame can carry: absent/null → omitted; anything but an object → REST. */
  const varsOf = (v: unknown): Mapped<Record<string, unknown> | undefined> =>
    v == null ? undefined : isPlainObject(v) ? v : UNMAPPED;
  /**
   * Runs a transport send; a synchronous throw (e.g. the frame encoder rejecting a value) happens
   * before anything reaches the wire, so it yields `undefined` and the caller falls back to REST.
   */
  const tryWire = <T>(send: () => T): T | undefined => {
    try {
      return send();
    } catch {
      return undefined;
    }
  };
  const commands: Record<string, (req: any, opts?: any) => unknown> = {
    completeJob: (req, callerOpts) => {
      const opts = snapshotOpts(callerOpts);
      const viaRest = (prior?: unknown) =>
        guardRest('completeJob', req?.jobKey, () =>
          rest.completeJob.call(pinned, req, withPriorAttempt(opts, prior))
        )();
      const { jobKey, variables, result, businessId, ...extra } = req ?? {};
      // Map only once the request is known to be wire-eligible, and treat a mapping throw
      // (e.g. a circular `activateElements[].variables`) as unmappable so it goes over REST.
      const mapped = unsupported(extra) ? UNMAPPED : safeMapJobResult(result);
      const vars = varsOf(variables);
      const ack =
        mapped !== UNMAPPED &&
        vars !== UNMAPPED &&
        (businessId == null || typeof businessId === 'string') &&
        tryWire(() =>
          transport.completeJob(String(jobKey), vars, undefined, leaseOf(extra), {
            ...mapped,
            businessId: businessId ?? undefined,
          })
        );
      return settle('completeJob', String(jobKey ?? ''), ack, viaRest, opts);
    },
    failJob: (req, callerOpts) => {
      const opts = snapshotOpts(callerOpts);
      const viaRest = (prior?: unknown) =>
        guardRest('failJob', req?.jobKey, () =>
          rest.failJob.call(pinned, req, withPriorAttempt(opts, prior))
        )();
      const { jobKey, retries, errorMessage, retryBackOff, variables, ...extra } = req ?? {};
      const vars = varsOf(variables);
      const ack =
        !unsupported(extra) &&
        vars !== UNMAPPED &&
        (retryBackOff == null || Number.isSafeInteger(retryBackOff)) &&
        tryWire(() =>
          transport.failJob(String(jobKey), retries, errorMessage, undefined, leaseOf(extra), {
            retryBackOff: retryBackOff ?? undefined,
            variables: vars,
          })
        );
      return settle('failJob', String(jobKey ?? ''), ack, viaRest, opts);
    },
    throwJobError: (req, callerOpts) => {
      const opts = snapshotOpts(callerOpts);
      const viaRest = (prior?: unknown) =>
        guardRest('throwJobError', req?.jobKey, () =>
          rest.throwJobError.call(pinned, req, withPriorAttempt(opts, prior))
        )();
      const { jobKey, errorCode, errorMessage, variables, ...extra } = req ?? {};
      const vars = varsOf(variables);
      const ack =
        !unsupported(extra) &&
        vars !== UNMAPPED &&
        tryWire(() =>
          transport.throwError(String(jobKey), errorCode, errorMessage, undefined, leaseOf(extra), {
            variables: vars,
          })
        );
      return settle('throwJobError', String(jobKey ?? ''), ack, viaRest, opts);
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
