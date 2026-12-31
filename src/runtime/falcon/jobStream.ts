// Low-level Falcon job stream with caller-controlled credits (issue #1015).
//
// `createJobWorker` drives one self-scheduling worker per job type. A host that schedules across
// job types itself (one global capacity shared by K types) needs the transport underneath: one
// Falcon socket, several subscriptions, and credits it grants and revokes itself.
//
// This module stays small and eager; the Falcon transport is reached through a dynamic import.

import type { TenantFilterEnum } from '../../gen/types.gen';
import { getMtlsMaterial, type MtlsMaterial } from '../auth';
import type { CamundaConfig } from '../unifiedConfiguration';
import {
  outsideTenantScope,
  resolveWorkerTenantScope,
  tenantScopeKey,
  type WorkerTenantClientConfig,
  type WorkerTenantScope,
} from '../workerTenants';
import { FalconUnavailableError } from './errors';
import {
  DEFAULT_FALCON_CONNECT_TIMEOUT_MS,
  type FalconSelectionClient,
  probeTopology,
  restBase,
  tlsFingerprint,
  within,
} from './selection';
import type { FalconTransport, JobFrame, Subscription } from './transport';

/**
 * What a {@link JobStream} runs on: `'falcon'` (one Nano Falcon WebSocket) or `'unavailable'`
 * (the server offers no Falcon endpoint, or the connection could not be made). On
 * `'unavailable'` a host keeps its own REST activation loop (`activateJobs`).
 *
 * @experimental Falcon (Nano) is experimental and for internal testing only. It may change or be removed in any release, without notice.
 */
export type JobStreamTransport = 'falcon' | 'unavailable';

/**
 * Options for {@link JobStream.subscribe}.
 *
 * @experimental Falcon (Nano) is experimental and for internal testing only. It may change or be removed in any release, without notice.
 */
export interface JobStreamSubscribeOptions<Job = any> {
  /** The job type to receive. One subscription per job type per stream. */
  type: string;
  /** Worker name recorded on activated jobs (default: the server's per-connection name). */
  worker?: string;
  /** Job lock timeout in ms (default: the server's default). */
  timeout?: number;
  /** Variables to fetch with each job (default: all). */
  fetchVariable?: string[];
  /**
   * Activate pushed jobs under a lease: each job carries a `jobLeaseToken` that its
   * complete / fail / error / updateJob echo automatically. Requires a server that advertises
   * it ({@link JobStream.leaseSupported}); subscribe throws otherwise.
   */
  withLease?: boolean;
  /**
   * Tenants whose jobs this subscription receives (REST `activateJobs` `tenantIds`). Empty or
   * omitted falls back to the client configuration (`CAMUNDA_TENANT_IDS`, then
   * `CAMUNDA_DEFAULT_TENANT_ID`), as for a job worker.
   */
  tenantIds?: string[];
  /**
   * Tenant filtering strategy (`PROVIDED` | `ASSIGNED`). With `ASSIGNED` the server uses the
   * tenants assigned to the authenticated principal, and no `tenantIds` are sent.
   */
  tenantFilter?: TenantFilterEnum;
  /** Credits to grant at subscribe time (default 0: nothing is pushed until {@link JobSubscription.grant}). */
  credits?: number;
  /**
   * Receive pushed jobs through a callback. Without it, consume the subscription as an async
   * iterable (`for await (const job of sub)`).
   */
  onJob?: (job: Job) => void;
}

/**
 * One job-type subscription on a {@link JobStream}.
 *
 * @experimental Falcon (Nano) is experimental and for internal testing only. It may change or be removed in any release, without notice.
 */
export interface JobSubscription<Job = any> extends AsyncIterable<Job> {
  /** The subscribed job type. */
  readonly type: string;
  /**
   * Credits granted and not yet consumed by a pushed job: the most jobs the server may still
   * push on this subscription.
   */
  readonly credits: number;
  /** Jobs delivered so far. */
  readonly delivered: number;
  /** True once unsubscribed (or the stream closed). */
  readonly closed: boolean;
  /**
   * Grant `n` more credits: the server may push up to `n` more jobs. The caller owns the budget
   * (typically 1 per free slot); credits are never replenished automatically.
   */
  grant(n: number): void;
  /**
   * Drop every outstanding credit: the server pushes nothing more until the next grant. The
   * subscription stays registered and the socket stays open. A job the server had already
   * dispatched before it saw the revoke is not delivered (it is left to time out and be
   * re-activated), so the caller's budget is never exceeded.
   */
  revoke(): void;
  /** Revoke and remove the subscription; the socket stays open. Ends the async iterator. */
  unsubscribe(): void;
}

/**
 * One Falcon connection carrying several caller-scheduled job subscriptions. Create it with
 * `client.openJobStream()`. Job commands (complete / fail / error) go over the same socket where
 * the frame can carry them, with the same 429/503 → REST and outcome-unknown rules as
 * `createJobWorker`.
 *
 * @experimental Falcon (Nano) is experimental and for internal testing only. It may change or be removed in any release, without notice.
 */
export interface JobStream<Job = any> {
  /** `'falcon'` when connected; `'unavailable'` when the host should use its own REST loop. */
  readonly transport: JobStreamTransport;
  /** Why the stream is unavailable (only set when {@link transport} is `'unavailable'`). */
  readonly unavailableReason?: string;
  /** Whether the server advertises leased activation over Falcon (`withLease`). */
  readonly leaseSupported: boolean;
  /** True while the socket is open (it reconnects by itself after a drop, replaying subscriptions with their outstanding credits). */
  readonly isOpen: boolean;
  /** Subscribe to a job type. Throws `FalconUnavailableError` on an unavailable stream. */
  subscribe(options: JobStreamSubscribeOptions<Job>): JobSubscription<Job>;
  /** Close the socket and end every subscription. Idempotent. */
  close(): void;
}

/**
 * Options for `client.openJobStream()`.
 *
 * @experimental Falcon (Nano) is experimental and for internal testing only. It may change or be removed in any release, without notice.
 */
export interface OpenJobStreamOptions {
  /** Bound (ms) on the connect + handshake (default: `CAMUNDA_FALCON_CONNECT_TIMEOUT_MS`). */
  connectTimeoutMs?: number;
}

/** The client surface the stream needs (structural, like the worker transport selection). */
export type JobStreamClient = FalconSelectionClient & {
  logger(): {
    scope(name: string): {
      warn(...a: any[]): void;
      info(...a: any[]): void;
      error?(...a: any[]): void;
    };
  };
};

/** The parts of the client's job-lease registry a stream uses (structural: no import here). */
interface LeaseRegistryLike {
  openStream(jobType: string | undefined): { attempt: unknown; close: () => void };
  register(job: object, via: any): unknown;
}

/** Builds the job object handed to the caller (the client's enrichActivatedJob). */
export type JobEnricher = (raw: Record<string, unknown>, commands: unknown) => unknown;

/** Streams opened per client, closed by stopAllWorkers(). */
const openStreams = new WeakMap<object, Set<JobStream>>();

/** openJobStream() calls still in progress per client: stopAllWorkers() cancels them too. */
const pendingOpens = new WeakMap<object, Set<AbortController>>();

/** Close every job stream opened on this client, and cancel every opening (stopAllWorkers). */
export function closeJobStreams(client: object): void {
  const pending = pendingOpens.get(client);
  if (pending) {
    pendingOpens.delete(client);
    for (const a of pending) a.abort();
  }
  const set = openStreams.get(client);
  if (!set) return;
  openStreams.delete(client);
  for (const s of set) s.close();
}

/**
 * configure() changed the client: let every open stream re-subscribe subscriptions whose
 * resolved tenant scope (e.g. the default tenant) changed. Called by the client.
 */
export function reconfigureJobStreams(client: object): void {
  for (const s of openStreams.get(client) ?? []) (s as FalconJobStream).refreshTenantScope?.();
}

/** Test seam: replace the dynamic transport import. */
let loadTransport: () => Promise<typeof import('./transport')> = () => import('./transport');
export function _setJobStreamTransportLoader(
  loader?: () => Promise<typeof import('./transport')>
): void {
  loadTransport = loader ?? (() => import('./transport'));
}

/**
 * Client settings a Falcon stream cannot honour, as a reason; undefined when it can. Mirrors the
 * job worker's REST-only rule: response validation (pushed jobs bypass the generated validators). Read from
 * the current configuration, so a configure() after opening is enforced on existing streams.
 */
export function streamIneligibleReason(client: JobStreamClient): string | undefined {
  // Fail closed on an unknown mode.
  const resMode = (client as any)._validation?.settings?.res;
  if (resMode !== undefined && resMode !== 'none')
    return `response validation (CAMUNDA_SDK_VALIDATION res:${resMode}) is not applied to pushed Falcon jobs`;
  return undefined;
}

function clientFetch(client: JobStreamClient): typeof fetch {
  const f = (client as any)._fetch;
  return typeof f === 'function' ? f : fetch;
}

class UnavailableJobStream implements JobStream {
  readonly transport = 'unavailable' as const;
  readonly leaseSupported = false;
  readonly isOpen = false;
  constructor(readonly unavailableReason: string) {}
  subscribe(): JobSubscription {
    throw new FalconUnavailableError(`job stream unavailable: ${this.unavailableReason}`);
  }
  close(): void {}
}

/**
 * Open a Falcon job stream for a client. Never rejects for an absent or unreachable Falcon
 * endpoint: it resolves to a stream whose `transport` is `'unavailable'`, with the reason.
 */
export async function openJobStream(
  client: JobStreamClient,
  enrich: JobEnricher,
  options: OpenJobStreamOptions = {}
): Promise<JobStream> {
  // Registered before the first await: stopAllWorkers() during discovery or the handshake
  // cancels this opening instead of missing it.
  const cancel = new AbortController();
  let pending = pendingOpens.get(client);
  if (!pending) {
    pending = new Set();
    pendingOpens.set(client, pending);
  }
  pending.add(cancel);
  try {
    return await openJobStreamInner(client, enrich, options, cancel.signal);
  } finally {
    pendingOpens.get(client)?.delete(cancel);
  }
}

async function openJobStreamInner(
  client: JobStreamClient,
  enrich: JobEnricher,
  options: OpenJobStreamOptions,
  signal: AbortSignal
): Promise<JobStream> {
  const log = client.logger().scope('falcon.stream');
  const cfg = client.getConfig();
  const connectTimeoutMs =
    options.connectTimeoutMs ??
    (cfg.falcon?.connectTimeoutMs && cfg.falcon.connectTimeoutMs > 0
      ? cfg.falcon.connectTimeoutMs
      : DEFAULT_FALCON_CONNECT_TIMEOUT_MS);
  const unavailable = (reason: string): JobStream => {
    log.info(`falcon.stream.unavailable: ${reason}`);
    return new UnavailableJobStream(reason);
  };
  const CANCELLED = 'the stream was closed (stopAllWorkers) while opening';
  // The stream is bound to the endpoint and TLS identity it was opened with: never send
  // credentials (or a replacement TLS identity) to it after configure() changed either.
  // Exact-address mode changes the socket URL without changing restAddress.
  const boundAddress = cfg.restAddress;
  const boundExact = cfg.restAddressExact === true;
  const boundTls = tlsFingerprint(cfg);
  const configChanged = () => {
    const now = client.getConfig();
    return (
      now.restAddress !== boundAddress ||
      (now.restAddressExact === true) !== boundExact ||
      tlsFingerprint(now) !== boundTls
    );
  };
  const CHANGED = 'the client configuration (endpoint or TLS) changed while opening';
  const ineligible = streamIneligibleReason(client);
  if (ineligible) return unavailable(ineligible);
  let tls: MtlsMaterial | undefined;
  let mod: typeof import('./transport') | undefined;
  try {
    // Bounded and cancellable: a stalled module load must not keep openJobStream() pending.
    mod = await within<typeof import('./transport') | undefined>(
      loadTransport(),
      connectTimeoutMs,
      () => undefined,
      signal
    );
  } catch (e) {
    return unavailable(`the Falcon transport could not be loaded (${(e as Error)?.message ?? e})`);
  }
  if (signal.aborted) return unavailable(CANCELLED);
  if (!mod)
    return unavailable(`loading the Falcon transport timed out after ${connectTimeoutMs} ms`);
  if (cfg.mtls) {
    tls = getMtlsMaterial(cfg as unknown as CamundaConfig, log as any);
    if (!tls)
      return unavailable(
        'custom TLS (mTLS / CA) cannot be applied to a Falcon socket in this runtime'
      );
    let ws: boolean | undefined;
    try {
      ws = await within<boolean | undefined>(
        mod.isWsAvailable(),
        connectTimeoutMs,
        () => undefined,
        signal
      );
    } catch {
      ws = false;
    }
    if (signal.aborted) return unavailable(CANCELLED);
    if (ws === undefined)
      return unavailable(`loading the optional "ws" module timed out after ${connectTimeoutMs} ms`);
    if (!ws)
      return unavailable(
        'custom TLS (mTLS / CA) on the Falcon socket needs the optional peer dependency "ws" (npm install ws)'
      );
  }
  if (signal.aborted) return unavailable(CANCELLED);
  if (configChanged()) return unavailable(CHANGED);
  let headers: Record<string, string> | undefined;
  try {
    // Bounded: a stalled auth provider must not leave openJobStream() pending forever.
    headers = await within<Record<string, string> | undefined>(
      client.getAuthHeaders(),
      connectTimeoutMs,
      () => undefined,
      signal
    );
  } catch (e) {
    return unavailable(`credential lookup failed (${(e as Error)?.message ?? e})`);
  }
  if (signal.aborted) return unavailable(CANCELLED);
  if (!headers) return unavailable(`credential lookup timed out after ${connectTimeoutMs} ms`);
  // The probe sends these credentials through the current client's fetch (TLS dispatcher).
  if (configChanged()) return unavailable(CHANGED);
  const probe = await probeTopology(
    cfg.restAddress,
    clientFetch(client),
    headers,
    undefined,
    signal
  );
  if (signal.aborted) return unavailable(CANCELLED);
  if (probe.kind === 'failed')
    return unavailable(`the /v2/topology probe failed (${probe.reason})`);
  if (probe.kind === 'absent')
    return unavailable('the server advertises no Falcon endpoint on /v2/topology');
  const nano = probe.info;
  if (configChanged()) return unavailable(CHANGED);
  const transport = new mod.FalconTransport({
    url: mod.falconUrl(restBase(cfg.restAddress, cfg.restAddressExact === true), nano.falconPath),
    headers: async () => {
      if (configChanged())
        throw new Error('falcon: client endpoint changed; not sending credentials');
      const h = await client.getAuthHeaders();
      // Recheck after the lookup: configure() can land while it resolves.
      if (configChanged())
        throw new Error('falcon: client endpoint changed; not sending credentials');
      return h;
    },
    connectTimeoutMs,
    warn: (m) => log.warn(m),
    tls,
    clock: client.clock,
    random: client.random,
    // Pushed jobs count as activations on the client's gate, as over REST.
    // A job from a previous endpoint says nothing about the current one: drop its outcome.
    onOutcome: (cls, status) => {
      if (configChanged()) return;
      (client as any)._bp?.recordOutcome?.(cls, status);
    },
  });
  const onAbort = () => transport.close();
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    await transport.connect();
  } catch (e) {
    transport.close();
    if (signal.aborted) return unavailable(CANCELLED);
    return unavailable(`the Falcon connection failed (${(e as Error)?.message ?? e})`);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
  if (signal.aborted) {
    transport.close();
    return unavailable(CANCELLED);
  }
  // configure() can land while the handshake is pending: never return a stream whose command
  // client would capture a different endpoint (or settings) from the socket's.
  if (configChanged()) {
    transport.close();
    return unavailable(CHANGED);
  }
  const lateIneligible = streamIneligibleReason(client);
  if (lateIneligible) {
    transport.close();
    return unavailable(lateIneligible);
  }
  const commands = mod.falconCommandClient(client as object, transport, boundAddress);
  const stream = new FalconJobStream(
    transport,
    // nano.falconPath on /v2/topology implies leased activation over Falcon.
    nano !== null,
    (raw) => enrich(raw, commands),
    () => streamIneligibleReason(client),
    () => (client as any).getConfig?.(),
    log,
    () => openStreams.get(client)?.delete(stream),
    () => (client as any)._leaseRegistry as LeaseRegistryLike | undefined,
    // The registry of the endpoint this socket was opened against (configChanged() was just
    // checked, synchronously): every frame of this stream is bookkept there and nowhere else.
    (client as any)._leaseRegistry as LeaseRegistryLike | undefined
  );
  let set = openStreams.get(client);
  if (!set) {
    set = new Set();
    openStreams.set(client, set);
  }
  set.add(stream);
  return stream;
}

type Log = ReturnType<ReturnType<JobStreamClient['logger']>['scope']>;

class FalconJobStream implements JobStream {
  readonly transport = 'falcon' as const;
  private readonly subs = new Map<string, FalconJobSubscription>();
  private closedFlag = false;
  constructor(
    private readonly falcon: FalconTransport,
    readonly leaseSupported: boolean,
    private readonly enrich: (raw: Record<string, unknown>) => unknown,
    private readonly ineligible: () => string | undefined,
    private readonly tenantConfig: () => WorkerTenantClientConfig | undefined,
    private readonly log: Log,
    private readonly onClose: () => void,
    private readonly leases: () => LeaseRegistryLike | undefined = () => undefined,
    private readonly issuingLeases: LeaseRegistryLike | undefined = leases()
  ) {}
  get isOpen(): boolean {
    return !this.closedFlag && this.falcon.isOpen;
  }
  subscribe(options: JobStreamSubscribeOptions): JobSubscription {
    if (this.closedFlag) throw new Error('job stream closed');
    if (!options || typeof options.type !== 'string' || options.type.length === 0)
      throw new TypeError('subscribe: `type` must be a non-empty string');
    if (this.subs.has(options.type))
      throw new Error(`subscribe: job type '${options.type}' is already subscribed on this stream`);
    if (options.withLease && !this.leaseSupported)
      throw new FalconUnavailableError(
        'withLease: this server does not advertise leased activation over Falcon (no `nano.falconPath` on /v2/topology)'
      );
    const reason = this.ineligible();
    if (reason) throw new FalconUnavailableError(`job stream unavailable: ${reason}`);
    // configure() switched the endpoint since this stream opened: its socket still talks to the
    // old endpoint, so a subscription's deliveries could never be bookkept correctly.
    if (this.leases() !== this.issuingLeases)
      throw new FalconUnavailableError(
        'job stream unavailable: the client configuration (endpoint or TLS) changed since the stream opened'
      );
    const initial = checkCredits(options.credits ?? 0, 'credits');
    const sub = new FalconJobSubscription(
      this.falcon,
      options,
      initial,
      this.enrich,
      this.ineligible,
      this.tenantConfig,
      this.log,
      () => {
        if (this.subs.get(options.type) === sub) this.subs.delete(options.type);
      },
      this.leases,
      this.issuingLeases
    );
    this.subs.set(options.type, sub);
    try {
      sub.start();
    } catch (e) {
      // The transport dropped its registration; drop ours too so the type can be retried.
      if (this.subs.get(options.type) === sub) this.subs.delete(options.type);
      try {
        sub.end(); // closes its job-lease stream guard
      } catch {
        /* the original subscribe error is the one to report */
      }
      throw e;
    }
    return sub;
  }
  /** Re-subscribe every subscription whose tenant scope changed (see reconfigureJobStreams). */
  refreshTenantScope(): void {
    if (this.closedFlag) return;
    for (const s of [...this.subs.values()]) s.refreshTenantScope();
  }
  close(): void {
    if (this.closedFlag) return;
    this.closedFlag = true;
    for (const s of [...this.subs.values()]) s.end();
    this.subs.clear();
    this.falcon.close();
    this.onClose();
  }
}

function checkCredits(n: number, what: string): number {
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 0)
    throw new RangeError(`${what} must be a non-negative integer, got ${String(n)}`);
  return n;
}

const NONE = Symbol('none');

class FalconJobSubscription implements JobSubscription {
  readonly type: string;
  private outstanding: number;
  private deliveredCount = 0;
  private ended = false;
  private readonly frame: Subscription;
  private readonly queue: Array<{ job: unknown; tenantId: unknown; jobKey: unknown }> = [];
  private readonly waiters: Array<(r: IteratorResult<unknown>) => void> = [];
  private leaseReg: LeaseRegistryLike | undefined;
  private leaseStream: { attempt: unknown; close: () => void } | undefined;
  /** The tenant scope last put on the wire (the getters below record it). */
  private sentScope: WorkerTenantScope = {};
  private readonly scopeOf: () => WorkerTenantScope;
  constructor(
    private readonly falcon: FalconTransport,
    private readonly opts: JobStreamSubscribeOptions,
    initialCredits: number,
    private readonly enrich: (raw: Record<string, unknown>) => unknown,
    private readonly ineligible: () => string | undefined,
    tenantConfig: () => WorkerTenantClientConfig | undefined,
    private readonly log: Log,
    private readonly detach: () => void,
    private readonly leases: () => LeaseRegistryLike | undefined = () => undefined,
    private readonly issuingLeases: LeaseRegistryLike | undefined = leases()
  ) {
    this.type = opts.type;
    this.outstanding = initialCredits;
    this.scopeOf = () => resolveWorkerTenantScope(opts, tenantConfig());
    const self = this;
    this.frame = {
      jobType: opts.type,
      worker: opts.worker ?? (undefined as unknown as string),
      // Read on every (re)subscribe: a reconnect replays exactly the credits still outstanding.
      get credits() {
        return self.outstanding;
      },
      timeoutMs: opts.timeout ?? (undefined as unknown as number),
      fetchVariables:
        opts.fetchVariable && opts.fetchVariable.length > 0 ? [...opts.fetchVariable] : null,
      ...(opts.withLease ? { withLease: true } : {}),
      // Tenant scope, read on every (re)subscribe: a reconnect replays the current set.
      get tenantIds() {
        self.sentScope = self.scopeOf();
        return self.sentScope.tenantIds;
      },
      get tenantFilter() {
        self.sentScope = self.scopeOf();
        return self.sentScope.tenantFilter;
      },
      onJob: (raw) => this.onPush(raw),
    };
  }
  get credits(): number {
    return this.outstanding;
  }
  get delivered(): number {
    return this.deliveredCount;
  }
  get closed(): boolean {
    return this.ended;
  }
  start(): void {
    // A push stream is a permanently outstanding activation for its type on the client's
    // job-lease registry, from before subscribe until it ends (design rules 8-10), exactly as
    // for a JobWorker's Falcon stream.
    const reg = this.issuingLeases;
    if (reg && typeof reg.openStream === 'function') {
      this.leaseReg = reg;
      this.leaseStream = reg.openStream(this.type);
    }
    // Synchronous while open, so a grant() right after subscribe() follows the subscribe frame.
    this.falcon.subscribeNow(this.frame);
  }
  grant(n: number): void {
    if (this.ended) throw new Error(`subscription '${this.type}' is closed`);
    checkCredits(n, 'grant');
    if (n === 0) return;
    this.outstanding += n;
    // While the link is down the grant is kept: the reconnect replays the outstanding total.
    // A throwing write is a failed grant: roll it back, or the reconnect would replay credits
    // the caller believes it never granted (and may have handed to another type).
    try {
      this.falcon.grantCredits(this.type, n);
    } catch (err) {
      this.outstanding -= n;
      throw err;
    }
  }
  /**
   * configure() changed the resolved tenant scope: re-send the subscription (with the credits
   * still outstanding) so the server stops pushing jobs of the old scope on a healthy link.
   */
  refreshTenantScope(): void {
    if (this.ended) return;
    if (tenantScopeKey(this.scopeOf()) === tenantScopeKey(this.sentScope)) return;
    try {
      this.falcon.resendSubscription(this.frame);
    } catch (e) {
      // The link is failing: the reconnect replays the current scope.
      this.log.warn('falcon.stream.resubscribe.error', e);
    }
  }
  revoke(): void {
    if (this.ended) return;
    this.outstanding = 0;
    // Nano replaces a job type's subscription on `subscribe`, resetting its credits to the
    // frame's value (0): the server pushes nothing more until the next grant.
    this.falcon.resendSubscription(this.frame);
  }
  unsubscribe(): void {
    if (this.ended) return;
    try {
      this.revoke();
    } finally {
      // A failed frame write must not prevent detachment and iterator termination.
      this.end();
    }
  }
  /** End locally: no more deliveries; the iterator finishes. */
  end(): void {
    if (this.ended) return;
    this.ended = true;
    this.outstanding = 0;
    try {
      this.falcon.unsubscribe(this.type, this.frame);
    } finally {
      // Raises the per-type `lost` fence before dropping the stream's lifetime guard.
      this.leaseStream?.close();
      this.detach();
    }
    for (const w of this.waiters.splice(0)) w({ value: undefined, done: true });
    this.queue.length = 0;
  }
  private onPush(raw: JobFrame): void {
    // Register at frame receipt, before any filtering: a dropped (or late) frame is still an
    // activation the broker made for this client, and it must invalidate older handles.
    try {
      // Only the issuing endpoint's registry: a frame must never supersede (and disable retries
      // of) a live activation of the same key on another endpoint's registry.
      const reg = this.leaseReg;
      if (reg && typeof reg.register === 'function' && raw && typeof raw === 'object') {
        reg.register(raw, this.leaseStream?.attempt);
      }
    } catch (e) {
      this.log.warn('falcon.stream.leaseRegister.error', e);
    }
    if (this.ended) return;
    if (this.leaseReg && this.leases() !== this.leaseReg) {
      // configure() switched the endpoint since subscribe: this frame came from the old
      // endpoint, but its handle would be bookkept on the new endpoint's registry, so an
      // acknowledgement could clear uncertainty for an unrelated job there. Never deliver it;
      // it is left to time out and be re-activated.
      this.log.warn(
        `falcon.stream.endpointChanged: job ${raw.jobKey} of type '${this.type}' left to time out`
      );
      return;
    }
    const jobLeaseToken =
      raw.jobLeaseToken ?? (typeof raw.leaseToken === 'string' ? raw.leaseToken : undefined);
    if (this.opts.withLease && (typeof jobLeaseToken !== 'string' || jobLeaseToken === '')) {
      // Never hand out a leased job unfenced. The push consumed a server credit the caller's
      // grant still covers: return it. Only while the caller still has an outstanding credit:
      // a late push after revoke() must not grant the server a fresh credit.
      this.log.warn(`falcon.stream.missingLeaseToken: job ${raw.jobKey} left to time out`);
      // A failed write must not escape: the socket's message handler rethrows callback errors,
      // which would be uncaught. The outstanding credit stays, so the reconnect replays it.
      if (this.outstanding > 0) {
        try {
          this.falcon.grantCredits(this.type, 1);
        } catch (e) {
          this.log.warn('falcon.credit.grant.error', e);
        }
      }
      return;
    }
    if (this.outstanding <= 0) {
      // Dispatched before the server saw a revoke (or a duplicate frame): delivering it would
      // exceed the caller's budget. Leave it to time out and be re-activated.
      this.log.warn(
        `falcon.stream.overBudget: job ${raw.jobKey} of type '${this.type}' pushed without an outstanding credit; left to time out`
      );
      return;
    }
    const reason = this.ineligible();
    if (reason) {
      // configure() changed the client after opening (response validation): never hand
      // out a job the current settings would not accept. Left to time out and be re-activated.
      this.log.warn(`falcon.stream.ineligible: job ${raw.jobKey} left to time out (${reason})`);
      return;
    }
    // configure() may have changed the tenant scope since the last subscribe: re-subscribe now,
    // and never deliver a job dispatched for the old scope. Its credit belonged to the replaced
    // subscription (the re-subscribe reset the server to the outstanding credits), so the
    // outstanding count is unchanged. Left to time out.
    this.refreshTenantScope();
    if (outsideTenantScope(this.scopeOf(), raw.tenantId)) {
      this.log.warn(
        `falcon.stream.outOfTenantScope: job ${raw.jobKey} (tenant ${String(raw.tenantId)}) left to time out`
      );
      return;
    }
    this.outstanding -= 1;
    this.deliveredCount += 1;
    const job = this.enrich({
      ...raw,
      ...(jobLeaseToken != null ? { jobLeaseToken } : {}),
      variables: raw.variables ?? {},
      customHeaders: raw.customHeaders ?? {},
    });
    if (this.opts.onJob) {
      try {
        const r: unknown = this.opts.onJob(job);
        // An async handler's rejection is logged, never left unhandled (no credit, no command).
        if (r && typeof (r as PromiseLike<unknown>).then === 'function')
          Promise.resolve(r).catch((e) =>
            this.log.warn(`falcon.stream.onJob rejected for job ${raw.jobKey}`, e)
          );
      } catch (e) {
        this.log.warn(`falcon.stream.onJob threw for job ${raw.jobKey}`, e);
      }
      return;
    }
    const w = this.waiters.shift();
    if (w) w({ value: job, done: false });
    else this.queue.push({ job, tenantId: raw.tenantId, jobKey: raw.jobKey });
  }
  /**
   * The next queued job still inside the current tenant scope. configure() can change the scope
   * after a job was queued but before the caller read it: such a job is never handed out (left
   * to time out), and the credit it consumed is returned so the caller's budget is unchanged.
   */
  private takeQueued(): unknown {
    while (this.queue.length > 0) {
      const q = this.queue.shift() as { job: unknown; tenantId: unknown; jobKey: unknown };
      this.refreshTenantScope();
      if (!outsideTenantScope(this.scopeOf(), q.tenantId)) return q.job;
      this.log.warn(
        `falcon.stream.outOfTenantScope: queued job ${String(q.jobKey)} (tenant ${String(q.tenantId)}) left to time out`
      );
      this.deliveredCount -= 1;
      if (this.ended) continue;
      this.outstanding += 1;
      try {
        this.falcon.grantCredits(this.type, 1);
      } catch (e) {
        // The outstanding credit stays, so the reconnect replays it.
        this.log.warn('falcon.credit.grant.error', e);
      }
    }
    return NONE;
  }
  [Symbol.asyncIterator](): AsyncIterator<unknown> {
    return {
      next: () => {
        const queued = this.takeQueued();
        if (queued !== NONE) return Promise.resolve({ value: queued, done: false });
        if (this.ended) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => this.waiters.push(resolve));
      },
      return: () => {
        this.unsubscribe();
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }
}
