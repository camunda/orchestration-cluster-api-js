# Design: job-lease deadline tracking for unfenced fail/error retries

Status: **proposal, for review.** No implementation code in this change. The implementation
follows in a separate issue once this note is accepted.

Issue: https://github.com/camunda/orchestration-cluster-api-js/issues/940
Background: https://github.com/camunda/orchestration-cluster-api-js/pull/917

## 1. Problem

With `jobCommandRetry.unfencedFailAndError: 'within-lease'`, a `failJob` / `throwJobError`
sent **without** a lease token is retried after an unknown outcome only while this worker
can still hold the job: until `deadline - leaseMarginMs`. The broker cannot tell an old
activation's unfenced command from a new one, so a retry sent after the lease expired can
fail or error a job that another worker (or this one) has activated again since.

Today (after https://github.com/camunda/orchestration-cluster-api-js/pull/917):

- The bound is the activation's **original** `deadline` (`src/runtime/retry.ts`,
  `executeJobCommand`).
- A timeout change made with the job's own helper (`job.modifyJobTimeout`, or `updateJob`
  with a `changeset.timeout` sent from a thread handler through `clientProxy`) marks **that
  activation object** stale (`markJobDeadlineStale`, `src/runtime/jobActions.ts`). A stale
  deadline closes the fence: no more unfenced retries.
- The Effect worker keeps a per-worker generation counter (`src/effect-worker.ts`,
  `ActivationGenerations`): a newer activation of the same job key, received by the same
  worker, stops retries of the older one.

Residual window (see rule 9 in section 3): fencing by this client stops it from *retrying*
commands for a newer activation (the handler still runs and may send its first unfenced
command), but an unfenced retry already sent with an unknown outcome can still
apply server-side to a later activation of the same key, even one this client polls itself.
Only lease-token (fenced) commands remove that window, for same-client and cross-client
cases alike.

Review rounds of https://github.com/camunda/orchestration-cluster-api-js/pull/917 found holes in three areas,
which this note addresses:

1. **Scope of tracking.** The stale marks and generations live on one activation object or
   one worker. A timeout change or re-activation seen by a *different* worker, a plain
   `client.updateJob(...)`, or `updateJobsBatchOperation` on the same client is invisible.
2. **Ordering after a timeout update.** A mark set on an activation does not affect a
   *later* activation of the same job key that was already received, or is received while
   the `updateJob` is outstanding, even though the shortened timeout can have expired the
   job and freed it for re-activation.
3. **Threaded worker registration.** In `ThreadedJobWorker`, activated jobs wait in
   `_jobQueue` until a thread is idle. Nothing about them is recorded until dispatch, so a
   job queued behind busy threads cannot be invalidated (and its generation is not known)
   while it waits; jobs dropped from the queue on stop are not cleaned up either.

## 2. Goals and non-goals

Goals:

- A single, **cluster-scoped** source of truth (per `CamundaClient` instance, keyed by
  cluster) for "may this activation's unfenced command still be retried?".
- **Fail closed**: whenever the SDK cannot prove the activation still holds the job, the
  unfenced retry stops. A wrong "stop" costs one non-retried command (the job times out and
  is re-activated, at-least-once delivery holds); a wrong "go" can fail the wrong activation.
- Every activation path (Promise `JobWorker`, `ThreadedJobWorker` including queued jobs,
  Effect worker, manual `activateJobs` + `enrichActivatedJob`) registers at **activation
  time**, before any handler or queue wait.
- No public API change except documentation (`etc/*.api.md` unchanged). Leased commands
  (lease token present) are unaffected: the broker fences them.

Non-goals:

- Cross-process coordination. Two processes (or two `CamundaClient` instances) cannot see
  each other's activations; the original deadline remains the only bound across them. This
  is documented, and it is why the bound is always the *minimum* of what is known.
- Extending leases. The registry never makes a deadline later than the activation's own.
- Changing behaviour for `unfencedFailAndError: 'off'` (default).

## 3. Design

### 3.1 Cluster-scoped lease registry (area 1)

A `JobLeaseRegistry`, internal (`src/runtime/jobLeaseRegistry.ts`), owned by the
`CamundaClient` and shared by every worker, the Effect layer and the `clientProxy` the
thread pool uses. Scope key: the client's resolved REST address (`CAMUNDA_REST_ADDRESS`
normalized) plus tenant-independent job key, because job keys are unique per cluster, not
per tenant or job type. A client that is reconfigured (`configure()`) to a different
address gets a fresh registry; the old one is dropped (its entries are fail-closed by
construction, see 3.4).

Data per job key:

```
JobEntry {
  generation: number          // monotonically increasing per registry, last activation
  activations: Map<gen, ActivationLease>
  invalidatedBefore: number   // sticky watermark: generations <= this are closed
  activationCount: number     // per-key count of distinct activations ever registered
}
ActivationLease {
  generation: number
  deadlineMs: number | undefined   // from the activated job
  state: 'open' | 'closed'
}
```

API (internal):

- `register(job): ActivationHandle` — called at activation time. Assigns the next
  generation, stores the deadline, returns a handle that is attached to the job object
  (symbol, as `JOB_DEADLINE_STALE` is today) and to the raw result. Registration is
  **idempotent per raw job object**: the registry keeps a `WeakMap<rawJob, handle>`, and a
  second `register` call for an object that already has a handle (the worker after the
  `client.activateJobs` wrapper, or enrichment after either) returns that handle unchanged
  and assigns no new generation. Only the first registration — in receipt order — orders
  generations, so delayed worker processing cannot promote an older activation.
- `isRetryFenced(handle): boolean` — true if the handle is closed, invalidated (watermark,
  pending invalidation, sticky window or barrier) **or superseded** (its generation is not
  the latest for the key, or its record is gone). No deadline or margin input. For a
  handle-less call the registry first resolves one by key (3.4); only a key the registry
  has never tracked has no handle at all.
- `mayRetryUnfenced(handle, now, margin): boolean` — true only if the handle's generation
  is the latest for the key, `generation > invalidatedBefore`, state is `open`, the deadline
  is known and `now < deadlineMs - margin`.
- `invalidate(jobKey, reason)` — sets `invalidatedBefore = generation` (current latest),
  closing every activation known so far (see 3.2).
- `release(handle)` — the activation settled (terminal command confirmed, or the job was
  dropped). Removes the activation; removes the key when no activation is left and no
  invalidation is pending (see 3.2).

`executeJobCommand` keeps its signature, but the registry is **not** mapped onto the
existing `JOB_DEADLINE_STALE_PROBE`. That probe is consulted by `retryFenceBroken()` for
every unfenced fail/error retry, including proven-not-applied 429/503 retries under the
default `'off'` policy (`src/runtime/retry.ts`). Mapping `!mayRetryUnfenced` onto it would
suppress those retries for missing deadlines or invalid margins, contradicting the
unchanged-`'off'` non-goal. Instead `jobCommandCallOptions` passes a separate
`JOB_LEASE_HANDLE` option, and the kernel consults `mayRetryUnfenced` **only** on the
unknown-outcome retry path (the `within-lease` branch). Proven-not-applied retries never
read the registry's deadline/margin eligibility, so `'off'` behaviour is unchanged for
missing deadlines. They **do** keep a fence check (`isRetryFenced`: invalidation, supersession, overlap guard), replacing today's
timeout-change check **and** today's `supersededProbe` in `retryFenceBroken()`:
`isRetryFenced(handle)` is consulted before **every** unfenced fail/error retry on a
tracked key (see the never-seen-key exception in 3.4), including 429/503 under `'off'`, so a timeout change during backoff, or a newer activation of the
same key received during backoff, still stops the retry. It also checks the overlap guard
below (3.3 rule 9). `isRetryFenced` never looks at deadlines or margins. The Effect worker's `ActivationGenerations` and the
per-object stale marks are replaced by the registry.

Bounded memory: entries are removed on release; an entry whose every deadline is past is
evictable on the next registry operation (a lazy sweep, O(expired)), so a worker that
crashes in a handler does not leak. A hard cap (e.g. 100 000 keys) evicts the oldest
activation records, and an evicted key fails closed (no handle → no retry). Eviction keeps
the key's header (generation counter, `evicted` flag), so an evicted key is always told apart
from a never-seen key; a header removed by the empty-header sweep is replaced by a bounded
`evictedKeys` tombstone set (overflow sets the sticky client-wide `historyOverflow` state, kept until a different-address `configure()` or disposal; see 3.4), never by silence. The sweep
works per **activation record**, not per key: each record whose deadline has passed is
removed individually even while other activations of the same key are live, and the cap
counts activation records as well as keys (a per-key record cap, e.g. 16, evicts the oldest
generations of a hot key first). Eviction never touches the key's `generation` counter,
its `invalidatedBefore` watermark or its pending invalidation: those live in a small
per-key header, so an evicted older generation can never re-appear as latest.

Headers are themselves reclaimed: a header with no activation records, no pending
invalidation and no outstanding activation request that could still deliver the key is
removed by the same sweep, so header storage is bounded by live records + pending
invalidations. A Falcon stream (3.3 rule 8) does **not** pin headers: it is tracked as an
outstanding request in the per-type request table, not per key, so it never blocks header
reclaim. The reclaim condition is local to the key: no live record and no pending
invalidation is enough, whatever the header's generation and whenever the stream opened.
Order is still preserved because any later Falcon (or REST) delivery of the key gets a
fresh, higher generation from the registry-wide counter, and the per-type overlap guard
(rule 9) keeps unfenced retries refused while the stream is open. A hard header cap backs this up: past it,
the oldest empty headers are dropped and the next registration of that key is registered
closed (fail closed). Reclaiming cannot revive an old handle: generations come from one
**registry-wide** monotonic counter (never reset per key), a re-registration always gets
a higher generation, and a handle whose record is missing is treated as superseded
(fail closed).

Pending invalidations are stored **separately** from activation records, in a
`pendingInvalidations: Map<jobKey, PendingInvalidation>` that neither the deadline sweep nor
the activation cap may evict. Re-registering a key consults this map first, so evicting the
activation record cannot produce a clean, open entry while an update is outstanding. The
pending map has its own cap. On overflow the registry enters **bounded overflow mode**: it
raises the client-wide barrier (3.2 rule 6, reason `overflow`), stops creating per-key
records for further timeout updates (storage stays at the cap), and instead counts them in
`unrecordedUpdates` and records `overflowStartedAt`. Overflow over-closes and never
under-closes. The overflow reason is cleared only when **both** hold: the pending map has
dropped below a low-water mark (e.g. 90 % of the cap), and the unrecorded updates are
accounted for — `unrecordedInFlight == 0`, none ended with an unknown outcome (one unknown
unrecorded update keeps the reason up until `configure()`), and only activations whose
request was sent after the last unrecorded update settled register open. `configure()`
clears it only under the reset rule below.

**Reset rule (applies to every "cleared by `configure()`" in this document).** `configure()`
also handles same-cluster changes such as logging (`src/runtime/camundaCore.ts`). The
registry is replaced, and pending invalidations, `uncertain` flags and barrier reasons are
dropped, **only** when the normalized cluster address changes. A `configure()` call that
keeps the address keeps the registry instance and all its state, because an earlier
unknown-outcome update can still apply on that cluster. Client disposal always drops it.

Failure cases handled:

| # | Case | Handled by |
|---|------|------------|
| R1 | Worker A shortens the timeout of a job; worker B on the same client holds an older handle of the same key | shared registry, `invalidate` closes all generations |
| R2 | Plain `client.updateJob({ jobKey, changeset: { timeout } })` outside any job helper | the `updateJob` operation wrapper calls `invalidate` (3.2) |
| R3 | `updateJobsBatchOperation` that changes timeouts | wrapper invalidates **every** registered key on that client (filter is server-side, so the affected set is unknown → fail closed) |
| R4 | Re-activation of a key received by a different worker on the same client | `register` bumps `generation`; older handles are no longer latest |
| R5 | Two clients / two processes | out of scope; original-deadline bound still applies; documented |
| R6 | Registry lost by `configure()` to another cluster | old handles reference the dropped registry, which answers `false` |
| R7 | Memory growth with crashing handlers, including under a persistent Falcon stream | lazy sweep of expired records and empty headers (not pinned by the stream) + record and header caps; evicted → fail closed |
| R15 | Worker re-registers a job the `activateJobs` wrapper already registered | idempotent per raw object; no new generation |
| R16 | Newer activation of the key received while an older one's 429/503 retry backs off | `isRetryFenced` includes supersession → retry stopped |
| R8 | Job key formatting differences (`bigint`, string, `JobKey` brand) | key normalized with `String()` in one place |
| R9 | Activation record evicted (cap or sweep) while a timeout update is outstanding, then the key is re-registered | pending invalidation kept in the non-evictable map; new handle registered closed |
| R10 | Default `'off'` policy, 429/503 on fail/error with a missing deadline | deadline/margin eligibility not consulted on proven-not-applied retries; `isRetryFenced` still applies (3.4); an open handle retries as today |
| R11 | Sustained overflow of unknown-outcome updates for distinct keys | bounded overflow mode: no new per-key records, barrier up, counter-based clearing |
| R13 | `configure()` with the same cluster address (e.g. logging change) while an update is uncertain or a barrier reason is up | registry kept; all state preserved (reset rule) |
| R14 | Hot key re-activated many times with at least one live deadline | per-record sweep + per-key record cap; header (generation, watermark, pending) kept |
| R12 | fail/error rejected 429/503 under `'off'` after a timeout change during backoff | `isRetryFenced` (invalidation, supersession, rule-9 overlap guard) on every unfenced retry |

Alternatives considered:

- **Per-worker state (status quo).** Simple, but misses R1–R4 by construction; the reason
  for this issue.
- **Module-global registry.** Catches more, but job keys from two clusters in one process
  could collide, and tests would share state. Rejected for client-scoped keyed by address.
- **Ask the broker (search the job's current deadline before each retry).** Exact, but adds
  a read per retry, the search API is eventually consistent (could report the old
  deadline), and it costs a request exactly when the network is unhealthy. Rejected.
- **Always require a lease token for retries.** Correct where supported, but servers that
  predate lease tokens are the reason `within-lease` exists. Kept as the recommendation in
  docs, not as the mechanism.

### 3.2 Sticky invalidation after a timeout update (area 2)

A timeout change does not move a known deadline earlier or later in our books: it makes
the deadline **unknown**. The registry therefore never stores a "new deadline"; it closes.

Rules:

1. `invalidate` is called **before** the `updateJob` request is sent (the request may land
   even if its response is lost), from one place: the client's `updateJob` /
   `updateJobsBatchOperation` operation wrapper, when the changeset carries `timeout`.
   The batch wrapper does not invalidate keys; it raises the client-wide barrier (rule 6).
   The job helpers and `clientProxy` thread path go through it, so no caller can bypass it.
2. Invalidation is **sticky over time**: `invalidatedBefore` is a watermark, not a flag on
   one object. It covers every activation registered so far, including those received
   while the update is outstanding (activation and update race on the wire).
3. It is **sticky over later activations** for a window: an activation registered *after*
   the invalidation is also closed until the update has settled **and** a full activation
   deadline has elapsed since, because the shortened timeout may already have expired the
   job and a later activation can be that re-activation receiving the old command's retry.
   Implementation: the pending invalidation records `updatesInFlight`, `uncertain`
   (some update for this key ended with an unknown outcome) and `lastSettledAt` (the time
   the last update for the key settled with a known outcome). `register` creates the handle
   already closed when any of these holds:
   - `updatesInFlight > 0`;
   - `uncertain` is set — an update whose outcome is unknown may still apply later, so no
     amount of elapsed time proves the deadline is current;
   - the activation **request** was not sent strictly after `lastSettledAt` — its response may carry a
     deadline computed before the update shortened it, even though it arrives later. Each
     activation call records `requestSentAt` and passes it to `register`.

   **Ordering uses a monotonic sequence, not wall-clock.** The SDK clock can return equal
   readings (`src/runtime/clock.ts`), so timestamps cannot order two events in the same
   millisecond. The registry keeps one counter `seq`, incremented on every activation send,
   update send and update settlement; `requestSentAt` and `lastSettledAt` are `seq` values,
   and a request counts as "after" only when `requestSeq > lastSettledSeq`, in both the
   registration check and the retirement check. Wall-clock is used only for deadlines and
   the sticky window. Wherever this document writes "sent before `lastSettledAt`", read
   "`requestSeq <= lastSettledSeq`".

   **Unknown outcome is tracked per HTTP attempt.** Both update wrappers retry through the
   generic retry layer (`src/runtime/camundaCore.ts`). The registry hooks every
   **attempt**, not the logical call: each attempt increments `updatesInFlight` before send;
   an attempt that times out, is aborted or loses its response sets `uncertain` (for a batch:
   adds the `batch:unknown` reason) even if a later attempt succeeds, because the earlier
   request may still apply. Only an attempt with a known outcome decrements without setting
   `uncertain`.

   Retirement (removing the pending invalidation): all updates for the key settled with a
   known outcome, `uncertain` is clear, every handle registered from an activation
   request sent before `lastSettledAt` is released or past its deadline, **and** no
   activation request sent before `lastSettledAt` is still awaiting its response. The
   registry tracks outstanding activation requests (`requestSentAt` per in-flight HTTP attempt, rule 10);
   one counts until its results are registered or the call has failed/been aborted, so it
   can no longer register anything. Time alone
   (`max(old deadlines)`) never retires it. `uncertain` is cleared only by confirmed
   **permanent removal** of the job: a successful `complete`. **No `fail` or `throwError`
   acknowledgement clears it**: the `throwError` 204 looks the same whether a boundary
   event caught the error or not, and an uncaught error raises a recoverable incident
   that, once resolved, re-activates the same key (as `fail` with retries 0 does). a `fail` with
   retries left (or a back-off) lets the job be re-activated, and a `fail` with
   `retries: 0` raises a recoverable incident (`jobs.yaml`; `incidents.yaml`), after which
   restoring retries and resolving the incident reopens the same key while an unknown
   update may still apply. `uncertain` is otherwise cleared by `configure()` to a different address (reset rule) or disposal.
   **Bounded lifetime (issue #1098, opt-in, off by default):** when `maxPendingAgeMs` is set
   (default `Infinity`, i.e. disabled), an entry that cannot otherwise retire (an `uncertain`
   update, or records with no deadline) retires once `maxPendingAgeMs` has
   passed since the key's last update settled; an unknown keyless/overflowed update ages out
   the same way. The settlement `seq` still closes every activation requested before it. Without
   this bound, such entries filled the pending-map cap and kept the `overflow` barrier (rule 6)
   up until a reset. Residual risk when enabled: the server computes the deadline when it
   processes the update, and the client cannot bound when that happens, so an update processed
   after age-out can still shorten a later activation's lease that is no longer fenced. By
   default entries retire only on confirmed removal or drain. A closed handle still works for fenced commands and
   for the first unfenced attempt; only retries after an unknown outcome are refused.
4. A failed `updateJob` (proven not applied: 4xx before the change, or 429/503) still
   leaves the watermark in place. We cannot always distinguish "not applied" from "unknown",
   and over-closing is the safe side.
5. A pending invalidation is not removed on `release`; only the retirement condition in
   rule 3 removes it, so a re-activation shortly after release is still closed.
6. **Client-wide barrier.** `updateJobsBatchOperation` returns once the batch is *created*,
   not completed (`jobs.yaml` batch response), and its filter is server-side, so the
   affected keys — including keys first activated while the batch runs — are unknown. The
   wrapper therefore raises a barrier **before** sending: every handle, existing or
   registered later, is closed while the barrier is up. The barrier is lowered only once
   server-side completion is established (the wrapper polls the batch operation's status
   until it reports **all items processed** — a terminal state alone is not enough, since
   `COMPLETED`/`PARTIALLY_COMPLETED`/`FAILED` may be reported with a null `endDate` while
   items remain (`batch-operations.yaml`); completion evidence is a non-null `endDate`
   and processed + failed item counts equal to the total. A `CANCELED` batch is not
   completion, and it is not a drain proof either: upstream acknowledges the cancel before it
   is distributed to other partitions, so a delayed partition can still apply timeout
   updates after `CANCELED` is observed, and the polling response exposes no cluster-wide
   "no items in flight" signal (`endDate` is set at cancellation). The `batch:<key>`
   reason of a cancelled batch is therefore **sticky**: it is lowered only by the reset rule
   (`configure()` to a different address) or disposal, never by a timer. A **suspended** batch can resume and
   apply its remaining updates (`batch-operations.yaml`), so suspension keeps the reason until
   confirmed completion; a cancel, suspended or not, makes it sticky until reset or disposal) **and** rule 3's "request sent before settle" check passes for
   each handle. If the submission outcome is unknown (no batch key), completion can never
   be established: the barrier stays up until `configure()` to a different address (reset rule) or client disposal. This
   over-closes, which only disables unfenced retries after unknown outcomes.

   The barrier is a **set of reasons**, not a flag: one `batch:<batchKey>` (or
   `batch:unknown`) entry per outstanding batch and one `overflow` entry (see 3.1). Unknown
   batch submissions are **coalesced** into one sticky `batch:unknown` reason (a counter,
   not one entry each). Known batches are capped (e.g. 1 000 tracked batch keys); beyond the
   cap, further batches join one sticky `batch:overflow` reason, lowered only by the reset
   rule. The reason set is therefore bounded by cap + 3.
   It is up while the set is non-empty; each reason is removed only by its own lowering
   condition, so completing one batch never lowers a barrier held by another batch or by
   overflow. `configure()` to a different address (reset rule) and disposal clear the whole set; a same-address `configure()` keeps it (R13).

   **Accepted trade-off (S23):** sticky `batch:unknown` / `batch:overflow` have no
   time-based lowering. A long-lived client that never changes address keeps the barrier
   up for its lifetime, so unfenced retries stay disabled (fenced commands still work).
   A drain-plus-timeout lowering was rejected: an unknown batch may still apply after any
   finite wait we could observe client-side, so lowering would re-open the S14 hole.

   Handles registered while the barrier is up are closed **permanently**: lowering the
   barrier never reopens them, because their activation request was sent before the batch
   completed and may carry a pre-batch deadline. Only activations whose request is sent
   after the barrier is lowered register open.

Failure cases handled:

| # | Case | Handled by |
|---|------|------------|
| S1 | `updateJob(timeout)` on activation 1, retry of activation 1's unfenced fail | watermark closes gen 1 (as today) |
| S2 | Activation 2 of the same key already received when activation 1's timeout is changed | watermark covers all generations ≤ latest |
| S3 | Activation 2 arrives while the `updateJob` is in flight | `updatesInFlight > 0` → registered closed |
| S4 | Shortened timeout expires the job, it is re-activated as gen 2, then gen 1's retry would fire | gen 1 closed by watermark; gen 2 registered closed when its `requestSeq <= lastSettledSeq`, or while the pending invalidation is not retired (rule 3) |
| S5 | `updateJob` response lost (unknown outcome) | invalidation happened before send; never rolled back |
| S6 | `updateJob` rejected | stays closed (rule 4) |
| S7 | Timeout *extended* | same handling: deadline unknown → closed. Documented trade-off |
| S8 | `updateJob` that changes only `retries` | no invalidation (`changeset.timeout` absent) |
| S9 | Job settled and released, then the update lands later | pending invalidation kept until retirement (rule 5) |
| S10 | `updateJob` outcome unknown; old deadlines expire; key re-activated | `uncertain` set → new handle closed; time never retires it |
| S11 | Activation request sent before a successful update, response arrives after it settles (stale deadline) | `requestSeq <= lastSettledSeq` → registered closed; retirement waits for that request even with no existing handles |
| S12 | Activation request sent after the update settled | registered open (no over-closing once retired) |
| S13 | Batch changes timeouts; a key first activated after batch creation but before completion | client-wide barrier closes it |
| S14 | Batch submission outcome unknown | barrier stays up (rule 6) |
| S15 | Batch completes; activation requested afterwards | barrier lowered; handle open |
| S16 | Handle registered while the barrier is up, checked after it is lowered | stays closed (rule 6) |
| S17 | Two batches outstanding, or a batch plus pending-map overflow; one reason clears | barrier stays up until every reason clears (rule 6) |
| S18 | Unknown update, then a successful `fail` (retries left, or retries 0 → incident) or `throwError` (uncaught → incident); key re-activated after retries restored / incident resolved | neither proves removal → `uncertain` kept → closed |
| S18a | Batch suspended, then resumed after more than one activation timeout | suspension keeps the `batch:<key>` reason → new handles closed until completion; a cancel keeps it sticky until reset |
| S20 | Activation request and update settlement in the same clock millisecond | `seq` ordering; equal or earlier → closed, request kept in retirement |
| S21 | First update attempt times out, generic retry succeeds; first attempt may still apply | per-attempt tracking → `uncertain` (batch: `batch:unknown`) |
| S22 | Sustained failed batch submissions | coalesced `batch:unknown` + batch cap; reason set bounded |
| S23 | Long-lived same-address client after an unknown/overflow batch | barrier stays up for client lifetime (accepted trade-off); unfenced retries disabled, fenced commands unaffected |
| S19 | Batch reports terminal state with null `endDate` / unprocessed items | barrier kept until all items processed |

Alternatives considered:

- **Per-object stale mark (status quo).** Misses S2–S4 and S9.
- **Store the new deadline** (`now + newTimeout`). Wrong under clock skew and when the
  update's outcome is unknown; also unsafe for S4, where the job has already moved on.
- **Invalidate after the response.** Misses the window where the request landed but the
  response is lost (S5) and the window while it is in flight (S3).
- **Permanent tombstone per key.** Simplest sticky rule, but leaks memory and blocks retries
  forever for a key re-activated days later. Rejected for the bounded window.

### 3.3 Registration at activation time in the threaded worker (area 3)

`ThreadedJobWorker` registers each job in `_onJobsActivated` (the same point the Promise
worker enriches), **before** pushing it onto `_jobQueue`. The handle travels with `raw`;
`_dispatchToThreadUnguarded` and `clientProxy` read it instead of registering.

Rules:

1. Register for every job of the activation batch, in batch order, before any is queued or
   dispatched (so a later job in the same batch with the same key — possible after a
   re-activation race — gets a higher generation).
2. Queued jobs are registered: an invalidation while a job waits closes it (S2/S3 apply).
3. While a job waits in the queue its deadline keeps running. On dequeue, if the handle is
   closed or `now >= deadline - margin`, the job is still dispatched (the handler may run;
   fenced commands are unaffected), but unfenced retries are refused, as for any other
   closed handle.
4. Jobs dropped from the queue (`stop()`, pool shutdown, dispatch failure) call `release`
   in the same code path that drops them, so nothing leaks.
5. The thread side never owns registry state. `clientProxy` resolves the handle from
   `jobContext` on the main thread; a thread that dies mid-job leaves the handle to the
   lazy sweep.
6. The Effect worker and the Promise worker register at the same point (directly after
   `activateJobs` returns, before the handler fiber / handler call). The manual path
   (`client.activateJobs`) registers every returned job in the operation wrapper, in
   receipt order, before the result is returned to the caller; `enrichActivatedJob` looks
   up and reuses that handle instead of registering. Generation order is therefore receipt
   order, not enrichment order: delayed or reversed enrichment cannot make an older
   activation "latest". A raw job that is never enriched still has a handle (so it can be
   invalidated and later activations order correctly); a raw object not obtained through
   the client wrapper has no handle and fails closed.
7. **Receipt order is not activation order.** A's response can be delayed while a plain
   unfenced `failJob` releases A and B is activated and received first. The registry tracks
   outstanding activation requests by `seq` (3.2): when two activation requests on the
   registry overlapped (each was sent before the other's response was received) and their
   responses carry the same key, both handles are registered **closed** — ambiguous order
   fails closed. Only non-overlapping activations use receipt order as generation order.
8. **Falcon push activations** bypass `client.activateJobs` (`JobWorker._onFalconJob`,
   `src/runtime/jobWorker.ts`). They register at frame receipt on the owning client's
   registry, before enrichment, and enrichment reuses that handle, so a Falcon activation
   invalidates older REST handles of the same key and vice versa. A Falcon stream counts as
   a permanently outstanding activation request for rule 7 and rule 9. Stopping a stream
   does not prove it drained: the broker may have activated jobs whose frames are discarded
   after unsubscribe (`src/runtime/falcon/transport.ts`). So closing a stream first raises
   the sticky per-type `lost` fence of rule 10 (same horizon), and only then removes the
   stream's lifetime guard; a drain proof (an end-of-stream acknowledgement) is not
   assumed.
9. **Overlap guard for retries.** Rule 7 only detects overlap once both responses are
   received. Until then, an unfenced retry of a command on key K is refused while **any**
   activation request for K's job type is still outstanding, **regardless of send order**
   (a long poll sent before the first attempt can still answer, and re-activate K, after
   that attempt applied and lost its response). An open Falcon stream for the
   job type counts as such a request for its whole life, so while one is open unfenced
   retries for that job type are refused (fail closed; fenced commands are unaffected).
   Documented trade-off: Falcon users get no unfenced unknown-outcome retries.
   The guard above covers polls already outstanding when the retry is attempted. The
   reverse order — retry sent first, poll sent second — is closed by a **per-type send
   gate**: while an unfenced retry of a command on key K is in flight or its outcome is
   unknown, the registry defers sending any new activation request for K's job type
   (REST poll of any worker kind on this client; Falcon subscribe) until that retry settles
   with a known outcome. "Never settles" has a defined, bounded trigger: when the retry is
   sent the registry arms a **gate watchdog** for it, due at the command's known-deadline
   cutoff (see "Known-deadline cutoff is kept" below) capped by a fixed watchdog bound
   (30 s, internal constant `DEFAULT_GATE_WATCHDOG_MS`; not user-configurable yet); a call
   with no known deadline has no cutoff, so its watchdog is due at that bound alone. On
   expiry the registry (a) raises the sticky `lost` fence for the type and only then (b)
   releases the gate. The retry's own request is not aborted (an abort cannot unsend bytes,
   so the outcome would stay unknown either way); it remains bounded by the HTTP request
   timeout. Implementation detail: one gate is armed per command, at its first unfenced
   retry, and held across that command's later attempts and backoffs; it settles when the
   command finishes — known if no gated attempt had an unknown outcome, otherwise unknown
   (fence raised, then release) without waiting for the watchdog. A retry that settles first disarms the
   watchdog. Cancellation: if the caller cancels the retry (`toCancelable` / client
   `close()`), the outcome is equally unknown, so cancellation takes the same expiry path
   (fence raised before release) rather than simply releasing the gate; a late settlement
   after expiry is ignored for gate purposes. If it never settles (unknown outcome), the gate converts into the
   sticky per-type `lost` fence of rule 10 and polling resumes, but every handle for that
   type registers closed, so this client never *retries* a command for a later activation
   of K. A closed handle is still dispatched (rule 3) and may send its first unfenced
   command (section 3.2); registering closed only refuses retries, it does not suppress
   the handler or that first command. That
   does **not** stop the timed-out retry itself: it is already on the wire and may still
   apply server-side after the resumed poll reactivated K, failing or completing the new
   activation. No client-side rule can prove an unknown-outcome request unable to apply
   (keeping sends blocked forever would stall the type), so this residual window is a
   **documented same-client limitation**: an unknown-outcome unfenced retry can land on a
   later activation of the same key. Users who need that guarantee must use lease-token
   (fenced) commands, which the broker rejects against a newer activation. When the gate
   converts to the `lost` fence for this reason, the registry emits one `warn`-level log
   per affected key naming the job key K and job type, stating that an unknown-outcome
   unfenced retry may still apply to a later activation, and recommending lease-token
   (fenced) commands. Registration cannot retract a command already on the wire; deferring the send is
   the only client-side coordination, and it is per client: another client (or process)
   polling the same type is outside this guarantee and needs fenced commands (documented
   limitation).
10. **Lost activation responses.** An `activateJobs` call (manual, Promise, Threaded or
   Effect worker) whose outcome is unknown (timeout, abort, reset, lost response) may have
   activated jobs on the broker that this client never receives. Design:
   - The SDK never replays or recovers a lost response: an aborted/failed call can no longer
     register or deliver anything (its fetch is aborted, a late body is discarded), so the
     lost jobs are never handed to a handler by this call. The activation is **not** retried
     as "the same" call; the next poll is a fresh request that the broker answers with jobs
     it can activate at that moment. The lost jobs are held by nobody until their lease
     expires (the client cannot bound when that is: server-side processing may start late and
     `requestTimeout: 0` means the broker default), after which the broker
     re-activates them and they are delivered once, through a normal registration. This is
     recovery by lease expiry; there is no double handling, because exactly one response
     (the later one) ever reaches a handler.
   - **Per HTTP attempt, not per logical call.** `activateJobs` already retries network
     failures inside `_invokeWithRetry` (`src/gen/operations.gen.ts`). The outstanding-request
     table (rule 7/9) is therefore keyed by attempt: every HTTP attempt gets its own `seq`,
     is entered before it is sent, and an attempt whose outcome is unknown (timeout, abort,
     reset) stays unknown even if a later attempt of the same call succeeds (a lost first
     response followed by an empty second response still leaves K held). This mirrors
     per-attempt tracking for `updateJob` (S21).
   - While a lost activation may hold a key, an older activation's unfenced retry on that
     key could fail the lost activation. So an unknown-outcome attempt raises a per-job-type
     **sticky `lost` reason**, which `isRetryFenced` honours like an outstanding request
     (rule 9). Unknown attempts of one job type are **coalesced** into that single reason (a
     counter, not an entry per attempt), and the set of tracked job types is capped: past the
     cap, one `lost:overflow` reason fences every job type (fail closed). Storage is
     therefore bounded by the job-type cap, however many polls fail.
   - The reason is **sticky** — it is not lowered by a computed expiry. A client-side bound
     such as `sentAt + requestTimeout + timeout` is unsafe: send time does not bound when
     the server starts processing (admission/queueing delay before the gateway schedules its
     relative long-poll timeout), and `requestTimeout: 0` (the REST workers' default) means
     "broker default long poll", not zero wait. No end-to-end execution bound is verifiable
     from the client, so none is used. Like `batch:unknown`, the reason is lowered only by
     the reset rule (`configure()` to a different address) or disposal. The outstanding-
     request table drops an attempt only once the `lost` reason is raised, so there is no
     instant where neither guards it.
   - **Accepted trade-off (same as S23):** after a lost activation response, unfenced
     retries on activation handles of that job type are refused for the client's lifetime
     (until the reset rule). Fenced commands are unaffected, and handle-less direct commands
     keep their compatibility path (3.4).
11. **Response-processing failures never lose track of activations.** A response that
   arrives (HTTP success) but whose processing throws — body parse/validation error,
   enrichment or registration error, a throwing dispatch/queue step, a worker callback that
   throws — must not leave activated keys untracked. Design:
   - As soon as a body is read, the **raw job keys** (and job type) are extracted with a
     minimal, non-validating scan and recorded against the attempt's `seq` **before** schema
     validation, enrichment or dispatch. Registration of handles then proceeds per rule 1.
   - Processing runs in a `try/finally`. In the `finally`, every recorded key that did not
     reach a registered handle is handled as a lost activation (rule 10): the per-type sticky
     `lost` reason is raised, **then** the attempt is dropped from the outstanding table (same
     ordering as rule 10, so no instant is unguarded). If the key scan itself fails (body not
     parseable at all), the attempt is treated as unknown outcome and raises `lost` for the
     request's job type.
   - Polling is unaffected: the worker's next poll proceeds normally. Only unfenced
     fail/error retries on older handles of the same type go through the per-type loss
     fence (`isRetryFenced`) and are refused; nothing on this path is fail-open.

Failure cases handled:

| # | Case | Handled by |
|---|------|------------|
| T1 | Job queued behind busy threads; another job's helper shortens its timeout (same key re-activated) | queued job registered → closed by watermark |
| T2 | Job waits in the queue past `deadline - margin` | rule 3, deadline check at retry time |
| T3 | Same key twice in one batch / consecutive batches | rule 1, ordered registration |
| T4 | `stop()` drops queued jobs | rule 4, release on drop |
| T5 | Dispatch to thread fails, job auto-failed | handle exists already; release after the fail settles |
| T6 | Thread crashes mid-handler | lazy sweep (R7) |
| T7 | Thread handler calls `updateJob` through `clientProxy` | proxy calls the client wrapper → registry `invalidate` (3.2 rule 1) |
| T8 | Raw job from manual `activateJobs` never enriched | registered at receipt; invalidations and generations apply |
| T9 | Manual activations A (older) and B (newer) of one key enriched in reverse order | generations from receipt order; A stays non-latest |
| T11 | A's activation response delayed; B (newer) received first; A arrives before its deadline | overlap detection → both closed (rule 7); retry attempted before the held response → refused (rule 9) |
| T12 | Falcon push activation of a key an older REST handle holds | registered at frame receipt on the client registry (rule 8) |
| T13 | Activation response lost (timeout/abort/reset) after the broker activated K, including a lost first attempt followed by a successful retry attempt of the same call | no handler gets K from that call; K recovered by lease expiry and delivered once by a later activation; per-attempt tracking raises the coalesced sticky `lost` reason for K's type, so older unfenced unknown-outcome retries are refused until the reset rule (rule 10) |
| T15 | Activation response received but processing throws (parse/validation, enrichment, registration, dispatch, callback) | keys recorded before processing; `finally` raises sticky `lost` for the type before dropping the attempt (rule 11); later retries fenced |
| T10 | Raw job object built by the caller, not from the client | no handle → fail closed on the unknown-outcome path; a 429/503 uses the bare-key lookup (3.4) |

Alternatives considered:

- **Register at dispatch (status quo).** Misses T1, T3 and the queue wait.
- **Register on the thread.** The registry would be per-thread (R1 again) and need message
  passing per check. Rejected.
- **Drop queued jobs whose deadline is near.** Changes delivery behaviour (the job would
  time out unhandled) for a retry-policy concern. Rejected; rule 3 only limits retries.

### 3.4 Fail-closed summary

Two checks, with distinct scopes (the tests in section 4 follow this split):

- `isRetryFenced(handle)` — consulted before **every** unfenced fail/error retry on a
  **tracked** key, under every policy (including 429/503 under `'off'` and under
  `within-lease`). Handle resolution: a job object carries its handle; a bare `jobKey`
  (direct `client.failJob({ jobKey })`) is looked up in the registry and resolved conservatively
  (see "Key-only calls" below: fenced unless the key has exactly one open record ever). True (stop) when: no handle on the unknown-outcome path; registry dropped; record evicted; generation not latest; generation ≤
  watermark; handle registered closed (pending invalidation, sticky window, barrier,
  overlap); any barrier reason up; an outstanding activation attempt or a `lost` /
  `lost:overflow` reason for the job type (rules 9, 10). Never looks at deadlines or margins.
- `mayRetryUnfenced(handle, now, margin)` — consulted **additionally**, only on the
  unknown-outcome retry path under `within-lease`. False when `isRetryFenced` is true, the
  deadline is missing, `now >= deadline - margin`, or the margin is invalid (existing rule).

**Never-seen keys (compatibility path, the only exception to the rule above).**
`client.failJob(...)` / `client.throwJobError(...)` called with a bare `jobKey` that the
registry has **never tracked** (no record, no header, no tombstone, e.g. a key from another
process) keep today's behaviour for **proven-not-applied** 429/503
retries under every policy: the registry has no knowledge of such a key, so it neither
grants nor refuses the retry, and the unchanged-`'off'` goal and the existing direct-call
case in `tests/job-command-lease-retry.test.ts` hold. "No handle → fenced" applies only to
the **unknown-outcome** path (`mayRetryUnfenced` false): a handle-less unknown-outcome
retry is still refused (T10). A job object that *was* received through this client is never
handle-less (it is registered at receipt, 3.3), so the compatibility path cannot bypass the
registry for tracked jobs. A bare key the registry knows (live record, invalidated,
superseded, overlap-guarded, or evicted via header/tombstone) is **not** handle-less: the
lookup goes through the conservative key-only resolution ("Key-only calls" below): it is
fenced unless the key's history holds exactly one generation, still open and never evicted,
and `isRetryFenced` applies to 429/503 as to any tracked handle. It never borrows the latest
record's handle. So passing `job.jobKey` to the direct method cannot skip the fence.
Summary of "no handle":
proven-not-applied + never-seen → `isRetryFenced` not consulted, retried as today;
unknown outcome + never-seen → refused; evicted/tombstoned → refused on both paths.

So a proven-not-applied (429/503) retry on a **closed** handle is refused, whatever the
policy; a 429/503 retry on an open handle with a missing deadline or invalid margin
proceeds as today. The legacy `JOB_DEADLINE_STALE_PROBE` and `supersededProbe` are removed,
not fed from the registry; the kernel reads `JOB_LEASE_HANDLE` only.

**Known-deadline cutoff is kept.** `retryFenceBroken()` today refuses every unfenced
fail/error retry (including 429/503 under `'off'`) whose backoff would land inside the
safety margin of a **known** deadline (`src/runtime/retry.ts`). That cutoff stays, as a
third check applied before every unfenced retry next to `isRetryFenced`. The cutoff is a
property of the **call**, not of the handle: its deadline is the earliest of the explicit
per-call deadline (`retry.deadline` in the call options, today's `exec.deadline`) and the
handle's deadline, when either is known. So it applies to **every call shape**, including a
bare-key call with no handle (or with a never-seen key) that passes an explicit deadline:
if `now + backoff >= deadline - margin`, the retry is refused, and the send guard re-checks
it right before the retry reaches the transport. A handle can only make the cutoff earlier,
never remove or extend an explicit one. An invalid margin falls back to a zero margin
(existing rule) for this cutoff; a call with neither deadline applies no cutoff
(compatibility, as today). Only the unknown-outcome path adds `mayRetryUnfenced`, which
additionally *requires* a known deadline. The existing regression test
`unfenced within-lease stops when backoff crosses the cutoff after 504 then 503`
(`tests/job-command-retry-uncertainty.test.ts`) stays unchanged and must keep passing.

**Key-only calls get no unknown-outcome retries on tracked keys.** A bare `jobKey` does not
say which activation issued it: if activation A is superseded by B before A's handler calls
`client.failJob({ jobKey })`, a latest-record lookup would hand A's call B's handle and
deadline. So a bare-key call on a tracked key is resolved conservatively: unknown-outcome
retries are **never** granted (an activation-bound handle — the job object's — is required
for `mayRetryUnfenced`); proven-not-applied retries pass only if the key has exactly one
record ever (per-key `activationCount == 1`, never evicted; the registry-wide `generation`
value is irrelevant, so the first activation of a second distinct key qualifies), that record is open and `isRetryFenced` is false. Any key
with a superseded, invalidated or evicted history fences key-only retries on both paths.

**History overflow overrides the never-seen exception.** When the `evictedKeys` tombstone
set overflows, a swept key's history is lost and it would look never-seen. The registry
then sets a client-wide `historyOverflow` state (separate from the pending-update
`overflow` barrier): while it is set, the never-seen compatibility path is closed and
bare-key 429/503 retries on unknown keys are refused. It also closes the
`activationCount == 1` exception for **every** key, tracked or not: a key swept from the
tombstones and then reactivated gets a fresh header with `activationCount == 1` and no
eviction flag, indistinguishable from a genuinely first activation, so an old handler's
bare-key retry could reach the new activation. While `historyOverflow` is set, any
key-only retry is therefore fenced (only activation-bound handles retry). It is **sticky**: no time bound
clears it (rule 10 rejects finite horizons because broker processing can be delayed and
lease expiry does not permanently retire a key), only the reset rule (`configure()` to a
different cluster address) or disposal. It never clears on pending-update drain.

## 4. Test matrix

All unit tests (no live Camunda), using the injected `fetch` seam and a fake clock as the
existing `tests/job-command-retry*.test.ts` do. "Retried" means a second REST attempt of an
unfenced `failJob` after an unknown outcome (e.g. a connection reset).

### 4.1 Registry (area 1)

| Test | Setup | Expect |
|------|-------|--------|
| R1-cross-worker | two `JobWorker`s on one client; A's handler shortens timeout of key K; B holds K (older gen) and its fail gets a reset | B not retried |
| R2-plain-updateJob | handler calls `client.updateJob` directly (not the helper) with `timeout` | own fail not retried |
| R2-retries-only | `updateJob` with `retries` only (S8) | retried |
| R3-batch | `updateJobsBatchOperation` with a timeout change | barrier up before send; every open handle on the client closed |
| R9-evict-reregister | update for K held in flight; evict K's activation record (cap and sweep variants); re-register K | new handle closed; pending invalidation still present |
| R9-pending-overflow | fill the pending-invalidation map past its cap | barrier raised; no pending entry dropped |
| R9-overflow-lower | after overflow, retire entries until below the low-water mark; activate a new key | `overflow` reason cleared; new handle open; handles registered during overflow stay closed |
| R10-explicit-deadline | bare-key `failJob`/`throwJobError` (no handle, key never seen and key tracked), explicit per-call `retry.deadline`, 429/503 then backoff crossing `deadline - margin`, under `'off'` and `'within-lease'` | not retried after the cutoff (one attempt sent; send guard also refuses); same call with a handle whose deadline is later still stops at the explicit deadline |
| R10-off-429 / R10-off-503 | default `'off'`, fail/error gets 429 or 503, open handle with no deadline and with an invalid margin | retried exactly as today; `mayRetryUnfenced` (deadline/margin) not consulted, `isRetryFenced` consulted and passes |
| R10-direct-429 / R10-direct-503 | `'off'` and `within-lease`, direct `client.failJob` / `client.throwJobError` with a bare key (no handle) gets 429 or 503 | retried exactly as today (compatibility path, 3.4); the same call on the unknown-outcome path (reset) is not retried |
| R10-direct-tracked-429 | `'off'` and `within-lease`, K activated through this client; K invalidated by `updateJob` (and superseded, overlap-guard, evicted variants); direct `client.failJob({ jobKey: job.jobKey })` gets 429 | not retried: key-only resolution fences it (invalidated record; or, for superseded/evicted variants, the key's history has more than one generation or was evicted), `isRetryFenced` true |
| R10-direct-never-seen-vs-evicted | bare key never seen vs. key whose record and header were swept (tombstone) | never-seen: 429 retried; evicted: 429 not retried |
| R10-key-only-distinct-keys | keys K1 and K2 each activated once (registry `generation` reaches 2); bare-key 429 on each | both retried: `activationCount == 1` per key, independent of the registry-wide counter |
| R10-direct-superseded-key | A superseded by open B; A's handler calls `client.failJob({ jobKey: A.jobKey })`; reset and 429 variants | neither retried: key-only call on a multi-generation key is fenced; B's own handle-bound retry unaffected |
| R10-direct-key-unknown-outcome | single open record, bare-key `failJob` gets a reset under `within-lease` | not retried (activation-bound handle required) |
| R10-cutoff-margin | 429/503 backoff landing inside the margin of a known deadline, `'off'` and `within-lease`; invalid-margin (zero fallback) and missing-deadline variants | inside margin: not retried; invalid margin uses 0; missing deadline retried as today |
| R10-history-overflow | sweep more distinct keys than the tombstone cap, then bare-key 429 on a swept key and on a truly new key; advance the fake clock 24 h | both refused; a swept key reactivated (fresh header, `activationCount == 1`) before the old handler's bare-key 429 is also refused, and a bare-key 429 on a first-ever activation of a new key is refused while the state holds; activation-bound handle retries still pass; still all refused after the fake clock advances 24 h and after pending-update drain; same-address `configure()` keeps it; only different-address `configure()` clears it |
| R10-closed-429 | `'off'` and `within-lease`, 429 on a closed handle (invalidated, superseded, barrier) | not retried: `isRetryFenced` applies to proven-not-applied retries too (3.4) |
| R4-reactivation | K activated by worker A, then by worker B | A's retry refused, B's allowed |
| R5-two-clients | same K on two clients, update on one | other client still retries within original deadline (documents the limit) |
| R6-configure | `configure()` to another address between activation and retry | not retried |
| R7-sweep | 10 000 activations, handlers throw without settling, advance clock past deadlines | record **and header** counts return to 0; evicted key not retried; old handle stays closed after the key is re-registered |
| R7-sweep-falcon | same as R7-sweep with a Falcon stream for the job type open throughout | header count returns to 0 while the stream stays open; re-delivered key gets a higher generation; unfenced retries still refused |
| R15-idempotent | Promise, Effect and threaded workers via `client.activateJobs`; delay worker processing of A past receipt of B | one generation per raw job; A never latest |
| R16-superseded-backoff | A's `failJob` gets 429 under `'off'`; B for the same key received during backoff | A's retry not sent |
| R8-key-forms | register as string, check as `bigint` / branded key | same entry |
| R11 | sustained unknown-outcome updates for distinct keys past the cap | pending map size stays ≤ cap; unfenced retries suppressed throughout; clears only after counters drain |
| R13-same-address | uncertain update + batch reason up; `configure()` changing only logging; new activation | registry instance unchanged; handle closed; then `configure()` to new address clears |
| R14-hot-key | K activated 1 000× with one live handle kept; others expire | records for K ≤ per-key cap; generation monotonic; pending invalidation intact |
| R12 | timeout `updateJob` during 429 backoff of a `fail` under `'off'` | retry suppressed; same with no timeout change retries as today |
| class: every activation path registers | parameterized over Promise, Threaded, Effect, Falcon, `enrichActivatedJob` | each job object carries a handle before the handler starts |
| class: every job command uses the registry | parameterized over all `isJobCommandOperation` methods | each call carries `JOB_LEASE_HANDLE`; the kernel calls `isRetryFenced` before every unfenced retry and `mayRetryUnfenced` only on the unknown-outcome path; the legacy stale/superseded probes are never read |

### 4.2 Sticky invalidation (area 2)

| Test | Setup | Expect |
|------|-------|--------|
| S1 | modify timeout, then own fail resets | not retried |
| S2 | gen 2 of K received, then gen 1's handler modifies timeout | gen 2 and gen 1 not retried |
| S3 | `updateJob` held open by fetch stub; gen 2 activated meanwhile | gen 2 registered closed |
| S4 | timeout shortened (known outcome), K re-activated as gen 2 from a request sent before settle | gen 1 and gen 2 not retried; gen 3 from a request sent after retirement retried |
| S5 | `updateJob` response is a reset | still closed |
| S6 | `updateJob` 400 | still closed |
| S7 | timeout extended | closed (documented) |
| S9 | job released, then re-activated before retirement | new gen closed |
| S10 | `updateJob` reset (unknown); advance clock past all old deadlines; re-activate K | closed; stays closed until K is permanently removed (successful `complete` only); no `fail` or `throwError` clears it |
| S11 | activation request sent; `updateJob` succeeds; retirement attempted with **no** existing handles; activation response delivered after | pending invalidation not retired; registered closed |
| S12 | `updateJob` succeeds; activation request sent after; old handles released | registered open |
| S13 | batch created (status RUNNING); new key K2 activated | K2 closed |
| S14 | batch submit reset (no batch key) | barrier stays up across clock advance; lowered only by `configure()` to a different address (reset rule) or disposal |
| S15 | batch status polled to COMPLETED; activation requested afterwards | open |
| S16 | batch RUNNING; K3 activated (registered closed); batch polled to COMPLETED; K3 fail gets a reset | K3 not retried |
| S17 | batches B1 and B2 running; B1 completes; new activation; then B2 completes; new activation | first closed, second open; same with B1 + overflow reason |
| S18 | `updateJob` reset (unknown); `fail` K with retries 2 succeeds; re-activate K; then `fail` retries 0, restore retries, resolve incident, re-activate K; then `throwError` K (204, uncaught → incident), resolve, re-activate K | closed every time (`uncertain` kept after every `fail` and `throwError`) |
| S18a | batch update; mock status SUSPENDED for 2× activation timeout, then ACTIVE, then completed | barrier up throughout suspension; new handle closed; lowered only after completion evidence |
| S20-same-ms | frozen clock; activation request sent, `updateJob` settles, response delivered, all in one ms | registered closed; pending not retired while request outstanding |
| S21-retry-hides | `updateJob` attempt 1 hangs/resets, attempt 2 succeeds (both update wrappers) | `uncertain` set / `batch:unknown` up; new activation closed |
| S22-bounded-reasons | 10 000 batch submissions that reset, plus > cap known batches | reason set size ≤ cap + 3 |
| S23-sticky-lifetime | unknown batch then 24 h fake-clock advance, same-address `configure()`, tracked count drained | `batch:unknown` still up; new activation closed; fenced complete succeeds; different-address `configure()` lowers it |
| S19 | batch poll returns `COMPLETED` with null `endDate`, then `PARTIALLY_COMPLETED` with items left, then all processed; also `CANCELED` | barrier up until all-processed; `CANCELED` (incl. a delayed partition applying an update after cancel is observed) keeps the reason sticky until reset |
| order: invalidate before send | fetch stub asserts registry state when the `updateJob` request arrives | already invalidated |
| class: every timeout-changing path | parameterized over `job.modifyJobTimeout`, `client.updateJob`, thread `clientProxy` `updateJob`, `updateJobsBatchOperation`, Effect client `updateJob` | each invalidates |

### 4.3 Threaded worker (area 3)

| Test | Setup | Expect |
|------|-------|--------|
| T1 | pool of 1 busy thread, K queued; invalidate K | dequeued job's fail not retried |
| T2 | K queued past `deadline - margin` | handler runs; fail not retried |
| T3 | batch with K twice | second gets higher gen; first refused |
| T4 | `stop()` with queued jobs | released; registry empty |
| T5 | dispatch failure | auto-fail uses existing handle; released after settle |
| T6 | thread terminated mid-handler | swept after deadline |
| T7 | thread handler `updateJob(timeout)` via proxy | invalidates on main thread |
| T8 | manual `activateJobs` raw job, never enriched; invalidate key | handle exists from receipt; closed |
| T9 | two manual activations of K, enrich newer first then older | older handle not latest; refused |
| T11-newer-first | activation A held; plain `failJob` releases A; B activated and delivered; A delivered | both closed; neither retried |
| T11-retry-before-held | Q's unfenced fail resets; P's activation request (sent after Q's first attempt) held; Q retry attempted; then P delivered | retry refused while P outstanding; also refused while a Falcon stream for the type is open |
| T11-retry-before-poll | Q's unfenced fail applies, reply lost; Q retry sent; a same-client poll for the type is due before the retry settles | poll send deferred until retry settles; on unknown outcome, `lost` fence raised and the later activation of K registers closed. Variant: the timed-out retry is then applied by the mock broker *after* the resumed poll reactivates K — assert the new activation's handle is closed (its handler is dispatched and its first command sent, but a retry of that command after 429/reset is refused), and the limitation is surfaced (warning log naming K and recommending lease tokens); the test documents that the server-side effect on the new activation is not prevented |
| T11-retry-never-settles | Q's unfenced retry fetch never resolves (mock holds the socket open); a same-type poll is due | poll deferred until the gate watchdog fires at the bounded cutoff (fake timers); `lost` fence raised before the gate releases; poll then resumes and K's later activation registers closed. Variant: caller cancels the retry before expiry → same ordering (fence before release); a late settlement after expiry does not re-open or re-close the gate |
| T11-poll-pending-before | P's long poll sent **before** Q's first fail attempt; that attempt applies but its response is lost; Q retry attempted while P held; P then delivers K | retry refused while P outstanding |
| T12-falcon | REST handle of K on client; Falcon frame for K | REST handle no longer latest; Falcon handle registered before enrichment |
| T13-lost-activation | gen 1 of K held by worker A; A's unfenced fail resets; worker B's poll is sent, the stub activates K and the response is lost (reset, and abort variant with a late body); fake clock advanced 24 h; then a later poll returns K | handler never invoked for the lost response; A's retry refused before and after the clock advance (sticky `lost`); after the lost lease the later poll delivers K exactly once (handler call count 1) with a higher generation; different-address `configure()` lowers `lost`, same-address keeps it |
| T13-attempt-retry | B's call: attempt 1 activates K and loses its response, `_invokeWithRetry` attempt 2 returns an empty success | `lost` raised for K's type despite the successful call; A's retry refused |
| T13-delayed-server | attempt with `requestTimeout` 20 s and a 15 s simulated admission delay, K activated at 19 s of the poll, lease 30 s; also `requestTimeout: 0`, missing and negative values | A's retry refused at every fake-clock point (including 51 s and 64 s after send): no client-computed expiry lowers the fence |
| T14-falcon-stop-before-frame | Falcon stream activates K on the broker, stream stopped before the frame is delivered; older REST handle of K gets 429/reset | not retried: stop raised the sticky `lost` fence before the stream guard was removed |
| T13-bounded | 10 000 failed polls over a few job types, then over more job types than the cap | one coalesced `lost` reason per type (storage independent of failure count); past the cap a single `lost:overflow` reason fences every type |
| T15-process-throws | gen 1 of K held by A; A's unfenced fail resets; B's poll returns K but the response handler is made to throw after activation (variants: schema validation throws, enrichment throws, dispatch/queue throws, body unparseable) | K recorded for the attempt before the throw; `lost` raised for K's type before the attempt leaves the outstanding table; A's retry refused; B's next poll proceeds and a later activation of K registers closed for older handles; no handler invoked twice |
| T10 | hand-built raw job enriched, key never seen | reset: not retried; 429: retried as today (compatibility path); key previously tracked: resolved by lookup, fenced |
| register-before-queue | spy: registry `register` called before `_jobQueue.push` | true for every job |

### 4.4 Regression guards kept

- Existing `executeJobCommand` tests for the deadline cutoff and margin stay unchanged
  (they now read the deadline through the handle). Tests that drive the legacy stale
  probe or `supersededProbe` directly are **rewritten** to drive the registry
  (`invalidate`, a newer `register`) because those probes are removed (3.1, 3.4); the
  asserted outcome (retry stopped) is the same.
- `tests/effect-worker-job-command-options.test.ts` keeps passing with the generation
  counter replaced.
- Leased commands: parameterized test that no registry state ever blocks a command that
  carries a lease token.
- `api:check`: no public surface change.

## 5. Documentation changes (with the implementation)

- README "Job command retries": replace "bounded by the original deadline only; timeout
  updates not tracked" with the client-scoped guarantee and the cross-client/process limit.
- JSDoc of `jobCommandRetry` in `src/runtime/camundaCore.ts` and the Effect worker comment:
  same.

## 6. Open questions for review

1. Is closing on a timeout **extension** (S7) acceptable, or should an extension made by the
   current latest activation keep it open? (Proposal: close; extension and an unknown
   outcome look the same to us.)
2. Batch invalidation (R3) closes every key on the client. Acceptable, or scope it by job
   type when the batch filter names one?
3. Registry cap default (100 000) and whether it needs a config knob. (Proposal: no knob.)
