// Low-level push-subscription API over Falcon with caller-controlled credits (issue #1015).
//
// `createJobWorker` drives one self-scheduling worker per job type. A host that schedules
// across job types itself (one global capacity shared by K types) uses this API instead: it
// opens one Falcon socket, subscribes to each type with zero credits, and grants credits to
// whichever type should get the next free slot.
//
// Like the job worker, the Falcon transport module is reached only through the selection's
// dynamic import, so a REST-only consumer never loads it.
import type { CamundaClient } from '../gen/CamundaClient';
import type { ActivateJobsResponses } from '../gen/types.gen';
import {
  closeFalconTransport,
  type FalconSelectionClient,
  type FalconWorkerTransportSelection,
  selectWorkerTransport,
} from './falcon/selection';
import type { JobFrame, Subscription } from './falcon/transport';
import { type EnrichedActivatedJob, enrichActivatedJob } from './jobActions';

type ActivatedJobResult = ActivateJobsResponses[200]['jobs'][number];

/** The transport a job stream runs on: `'falcon'`, or `'unavailable'` (use your own REST loop). */
export type JobStreamTransport = 'falcon' | 'unavailable';

/** Options for `CamundaClient.openJobStream`. */
export interface OpenJobStreamOptions {
  /**
   * How to reach Falcon. `'auto'` (default unless `CAMUNDA_WORKER_TRANSPORT=falcon`) probes
   * `/v2/topology` and reports `'unavailable'` when the server offers no Falcon endpoint or the
   * connect fails. `'falcon'` skips the probe and rejects when it cannot connect. `'rest'`
   * always reports `'unavailable'`.
   */
  transport?: 'auto' | 'falcon' | 'rest';
}

/** Options for {@link JobStream.subscribe}. */
export interface JobSubscriptionOptions {
  /** The job type to subscribe to. One subscription per type per stream. */
  type: string;
  /** Worker name recorded on activated jobs (default: the client's worker name, else `job-stream`). */
  worker?: string;
  /** Job lock duration in milliseconds (default: the client's job timeout, else 60000). */
  timeout?: number;
  /** Variables to fetch with each job (default: all). */
  fetchVariable?: string[];
  /**
   * Activate jobs under a lease: each pushed job carries a `jobLeaseToken` that its
   * complete/fail/error commands echo (see {@link JobStream.leaseSupported}). `subscribe()`
   * throws when the server does not advertise lease support, so the fence is never dropped.
   */
  withLease?: boolean;
  /** Credits to grant at subscribe time (default 0: nothing is pushed until {@link JobSubscription.grant}). */
  credits?: number;
  /**
   * Called for each pushed job. Without it, jobs are buffered for the subscription's async
   * iterator.
   */
  onJob?: (job: EnrichedActivatedJob) => void;
}

/**
 * One job-type subscription on a {@link JobStream}. The caller owns its credits: the server
 * pushes at most as many jobs as were granted (and not revoked).
 */
export interface JobSubscription extends AsyncIterable<EnrichedActivatedJob> {
  /** The subscribed job type. */
  readonly type: string;
  /** Credits granted and not yet consumed by a pushed job (or revoked). */
  readonly credits: number;
  /** Jobs delivered so far. */
  readonly delivered: number;
  /** Resolves once the subscribe frame was sent; rejects when subscribing failed. */
  readonly ready: Promise<void>;
  /** Grant `n` more credits (a positive integer). */
  grant(n: number): void;
  /**
   * Withdraw every outstanding credit: the server stops pushing this type. Jobs already in
   * flight when the server processes the revoke are still delivered (they were within an
   * earlier grant). Returns the number of credits withdrawn.
   */
  revoke(): number;
  /** Revoke and stop delivering. The async iterator ends. The socket stays open. */
  unsubscribe(): void;
}

/** One Falcon socket carrying several caller-scheduled subscriptions. */
export interface JobStream {
  /** `'falcon'` when the socket is open, `'unavailable'` when the host should use REST. */
  readonly transport: JobStreamTransport;
  /** Why the stream is unavailable (only set when `transport` is `'unavailable'`). */
  readonly reason?: string;
  /** Whether the server supports leased activation over Falcon (`withLease`). */
  readonly leaseSupported: boolean;
  /** Subscribe to a job type. Throws when the stream is unavailable or closed. */
  subscribe(opts: JobSubscriptionOptions): JobSubscription;
  /** Close the socket and end every subscription. */
  close(): void;
}

/** Open job streams per client, closed by `stopAllWorkers()`. */
const openStreams = new WeakMap<object, Set<JobStream>>();

/** Close every job stream opened on `client` (used by `stopAllWorkers`). */
export function closeJobStreams(client: object): void {
  const set = openStreams.get(client);
  if (!set) return;
  openStreams.delete(client);
  for (const s of [...set]) s.close();
}

/** Default job lock duration when neither the subscription nor the client sets one. */
const DEFAULT_TIMEOUT_MS = 60_000;

/**
 * The selection client the stream uses: the real client, with the transport mode replaced.
 * It is a distinct object, so the stream gets its own socket (selection is per client
 * object), independent of the client's job workers.
 */
function streamSelectionClient(
  client: CamundaClient,
  mode: 'auto' | 'falcon'
): FalconSelectionClient {
  return new Proxy(client as any, {
    get(target, prop) {
      if (prop === 'getConfig') {
        return () => {
          const cfg = target.getConfig();
          return { ...cfg, falcon: { ...(cfg.falcon ?? {}), transport: mode } };
        };
      }
      const v = Reflect.get(target, prop, target);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  }) as FalconSelectionClient;
}

function unavailable(reason: string): JobStream {
  return {
    transport: 'unavailable',
    reason,
    leaseSupported: false,
    subscribe() {
      throw new Error(`job stream unavailable: ${reason}`);
    },
    close() {},
  };
}

/** Open a job stream for `client` (see `CamundaClient.openJobStream`). */
export async function openJobStream(
  client: CamundaClient,
  opts: OpenJobStreamOptions = {}
): Promise<JobStream> {
  const cfg = (client as any).getConfig();
  const configured = cfg.falcon?.transport;
  const mode = opts.transport ?? (configured === 'falcon' ? 'falcon' : 'auto');
  if (mode === 'rest') return unavailable('transport: rest');
  // Pushed jobs skip the generated activateJobs response validation, as on job workers.
  const resMode = (client as any)._validation?.settings?.res;
  if (resMode !== undefined && resMode !== 'none') {
    const reason = `response validation (res:${resMode}) is not supported over Falcon`;
    if (mode === 'falcon') throw new Error(reason);
    return unavailable(reason);
  }
  const selClient = streamSelectionClient(client, mode);
  const selection = await selectWorkerTransport(selClient);
  if (selection.kind !== 'falcon') {
    // A background re-probe may still be running in auto mode: stop it, the host uses REST.
    closeFalconTransport(selClient);
    return unavailable('the server offers no Falcon endpoint, or connecting to it failed');
  }
  const leaseSupported = await selection.leaseSupport();
  return new FalconJobStream(client, selClient, selection, leaseSupported);
}

class FalconJobStream implements JobStream {
  readonly transport = 'falcon' as const;
  private closed = false;
  private readonly subs = new Map<string, FalconJobSubscription>();
  private readonly commands: CamundaClient;

  constructor(
    private readonly client: CamundaClient,
    private readonly selClient: FalconSelectionClient,
    readonly selection: FalconWorkerTransportSelection,
    readonly leaseSupported: boolean
  ) {
    this.commands = selection.module.falconCommandClient(
      client,
      selection.transport,
      selection.restAddress
    );
    const set = openStreams.get(client) ?? new Set<JobStream>();
    openStreams.set(client, set);
    set.add(this);
  }

  subscribe(opts: JobSubscriptionOptions): JobSubscription {
    if (this.closed) throw new Error('job stream closed');
    if (typeof opts?.type !== 'string' || opts.type === '') {
      throw new Error('subscribe: `type` must be a non-empty string');
    }
    if (this.subs.has(opts.type)) {
      throw new Error(`subscribe: job type '${opts.type}' is already subscribed on this stream`);
    }
    if (opts.withLease && !this.leaseSupported) {
      throw new Error(
        'subscribe: withLease needs a Nano server that advertises leased activation over Falcon (the "falconLease" capability), and this server does not'
      );
    }
    const initial = opts.credits ?? 0;
    assertCredits(initial, true);
    const sub = new FalconJobSubscription(this, opts, initial);
    this.subs.set(opts.type, sub);
    return sub;
  }

  /** @internal */
  _drop(sub: FalconJobSubscription): void {
    if (this.subs.get(sub.type) === sub) this.subs.delete(sub.type);
  }

  /** @internal */
  _enrich(raw: JobFrame, jobLeaseToken: string | undefined): EnrichedActivatedJob {
    return enrichActivatedJob(
      {
        ...raw,
        ...(jobLeaseToken != null ? { jobLeaseToken } : {}),
        variables: raw.variables ?? {},
        customHeaders: raw.customHeaders ?? {},
      } as unknown as ActivatedJobResult,
      this.commands,
      this.client.logger().scope(`job:${raw.jobKey}`),
      this.client.clock
    );
  }

  /** @internal */
  get _client(): CamundaClient {
    return this.client;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const s of [...this.subs.values()]) s._end();
    this.subs.clear();
    closeFalconTransport(this.selClient);
    openStreams.get(this.client)?.delete(this);
  }
}

function assertCredits(n: number, allowZero: boolean): void {
  if (!Number.isInteger(n) || n < 0 || (!allowZero && n === 0)) {
    throw new Error(`credits must be a ${allowZero ? 'non-negative' : 'positive'} integer: ${n}`);
  }
}

class FalconJobSubscription implements JobSubscription {
  readonly type: string;
  readonly ready: Promise<void>;
  /** Outstanding credits: replayed on reconnect (the server resets them per socket). */
  private outstanding: number;
  /**
   * Pushes still allowed: every grant raises it, a push lowers it. A revoke keeps it, so jobs
   * the server pushed before it saw the revoke are still delivered; anything beyond it is a
   * push past the caller's budget and is dropped (it times out and is re-activated).
   */
  private allowed: number;
  private deliveredCount = 0;
  private ended = false;
  private readonly withLease: boolean;
  private readonly onJob?: (job: EnrichedActivatedJob) => void;
  private readonly buffer: EnrichedActivatedJob[] = [];
  private readonly waiters: Array<(r: IteratorResult<EnrichedActivatedJob>) => void> = [];
  private readonly frame: Subscription;

  constructor(
    private readonly stream: FalconJobStream,
    opts: JobSubscriptionOptions,
    initial: number
  ) {
    this.type = opts.type;
    this.outstanding = initial;
    this.allowed = initial;
    this.withLease = opts.withLease === true;
    this.onJob = opts.onJob;
    const cfg = (stream._client as any).getConfig?.();
    const defaults = cfg?.workerDefaults ?? {};
    const self = this;
    this.frame = {
      jobType: opts.type,
      worker: opts.worker ?? defaults.workerName ?? 'job-stream',
      get credits() {
        return self.outstanding;
      },
      timeoutMs: opts.timeout ?? defaults.jobTimeoutMs ?? DEFAULT_TIMEOUT_MS,
      fetchVariables:
        opts.fetchVariable && opts.fetchVariable.length > 0 ? [...opts.fetchVariable] : null,
      ...(this.withLease ? { withLease: true } : {}),
      onJob: (raw) => this.push(raw),
    };
    this.ready = stream.selection.transport.subscribe(this.frame);
    // Observed here so an unawaited `ready` never surfaces as an unhandled rejection.
    this.ready.catch(() => this._end());
  }

  get credits(): number {
    return this.outstanding;
  }

  get delivered(): number {
    return this.deliveredCount;
  }

  grant(n: number): void {
    if (this.ended) throw new Error(`subscription '${this.type}' has ended`);
    assertCredits(n, false);
    this.outstanding += n;
    this.allowed += n;
    // Not open yet (or reconnecting): the (re)subscribe sends the outstanding credits.
    this.stream.selection.transport.grantCredits(this.type, n);
  }

  revoke(): number {
    const withdrawn = this.outstanding;
    this.outstanding = 0;
    if (this.ended) return withdrawn;
    // Nano has no unsubscribe frame: a subscribe for the same type replaces the server-side
    // subscription and resets its credits to the frame's `jobCredits`, here 0.
    try {
      this.stream.selection.transport.resubscribe(this.frame);
    } catch {
      /* link down: the reconnect replays the subscription with 0 credits */
    }
    return withdrawn;
  }

  unsubscribe(): void {
    if (this.ended) return;
    this.revoke();
    this._end();
  }

  /** @internal End delivery: drop the local registration and finish the iterator. */
  _end(): void {
    if (this.ended) return;
    this.ended = true;
    this.outstanding = 0;
    this.stream.selection.transport.unsubscribe(this.type, this.frame);
    this.stream._drop(this);
    for (const w of this.waiters.splice(0)) w({ value: undefined, done: true });
  }

  private push(raw: JobFrame): void {
    if (this.ended) return;
    const warn = (msg: string) => this.stream._client.logger().scope('falcon').warn(msg);
    const jobLeaseToken =
      typeof raw.jobLeaseToken === 'string'
        ? raw.jobLeaseToken
        : typeof raw.leaseToken === 'string'
          ? raw.leaseToken
          : undefined;
    if (this.withLease && (jobLeaseToken === undefined || jobLeaseToken === '')) {
      // Never hand out a job unfenced when a lease was requested; it times out and is
      // re-activated. The push consumed a server credit: account for it.
      this.allowed = Math.max(0, this.allowed - 1);
      this.outstanding = Math.max(0, this.outstanding - 1);
      warn(`job stream: dropping job ${raw.jobKey} of '${this.type}' pushed without a lease token`);
      return;
    }
    if (this.allowed <= 0) {
      warn(
        `job stream: dropping job ${raw.jobKey} of '${this.type}' pushed beyond the granted credits`
      );
      return;
    }
    this.allowed -= 1;
    this.outstanding = Math.max(0, this.outstanding - 1);
    this.deliveredCount += 1;
    const job = this.stream._enrich(raw, jobLeaseToken);
    if (this.onJob) {
      try {
        this.onJob(job);
      } catch (e) {
        warn(`job stream: onJob threw for job ${raw.jobKey}: ${(e as Error)?.message ?? e}`);
      }
      return;
    }
    const w = this.waiters.shift();
    if (w) w({ value: job, done: false });
    else this.buffer.push(job);
  }

  [Symbol.asyncIterator](): AsyncIterator<EnrichedActivatedJob> {
    return {
      next: () => {
        const job = this.buffer.shift();
        if (job) return Promise.resolve({ value: job, done: false });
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
