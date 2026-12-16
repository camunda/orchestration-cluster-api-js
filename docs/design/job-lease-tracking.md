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
  (symbol, as `JOB_DEADLINE_STALE` is today) and to the raw result.
- `mayRetryUnfenced(handle, now, margin): boolean` — true only if the handle's generation
  is the latest for the key, `generation > invalidatedBefore`, state is `open`, the deadline
  is known and `now < deadlineMs - margin`.
- `invalidate(jobKey, reason)` — sets `invalidatedBefore = generation` (current latest),
  closing every activation known so far (see 3.2).
- `release(handle)` — the activation settled (terminal command confirmed, or the job was
  dropped). Removes the activation; removes the key when no activation is left and no
  invalidation is pending (see 3.2).

`executeJobCommand` keeps its signature: `jobCommandCallOptions` builds the existing
`JOB_DEADLINE_STALE_PROBE` from `!registry.mayRetryUnfenced(...)`, so the retry kernel and
its existing tests stay as they are. The Effect worker's `ActivationGenerations` and the
per-object stale marks are replaced by the registry.

Bounded memory: entries are removed on release; an entry whose every deadline is past is
evictable on the next registry operation (a lazy sweep, O(expired)), so a worker that
crashes in a handler does not leak. A hard cap (e.g. 100 000 keys) evicts the oldest
entries, and an evicted key fails closed (no handle → no retry).

Failure cases handled:

| # | Case | Handled by |
|---|------|------------|
| R1 | Worker A shortens the timeout of a job; worker B on the same client holds an older handle of the same key | shared registry, `invalidate` closes all generations |
| R2 | Plain `client.updateJob({ jobKey, changeset: { timeout } })` outside any job helper | the `updateJob` operation wrapper calls `invalidate` (3.2) |
| R3 | `updateJobsBatchOperation` that changes timeouts | wrapper invalidates **every** registered key on that client (filter is server-side, so the affected set is unknown → fail closed) |
| R4 | Re-activation of a key received by a different worker on the same client | `register` bumps `generation`; older handles are no longer latest |
| R5 | Two clients / two processes | out of scope; original-deadline bound still applies; documented |
| R6 | Registry lost by `configure()` to another cluster | old handles reference the dropped registry, which answers `false` |
| R7 | Memory growth with crashing handlers | lazy sweep of expired entries + cap; evicted → fail closed |
| R8 | Job key formatting differences (`bigint`, string, `JobKey` brand) | key normalized with `String()` in one place |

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
   The job helpers and `clientProxy` thread path go through it, so no caller can bypass it.
2. Invalidation is **sticky over time**: `invalidatedBefore` is a watermark, not a flag on
   one object. It covers every activation registered so far, including those received
   while the update is outstanding (activation and update race on the wire).
3. It is **sticky over later activations** for a window: an activation registered *after*
   the invalidation is also closed until the update has settled **and** a full activation
   deadline has elapsed since, because the shortened timeout may already have expired the
   job and a later activation can be that re-activation receiving the old command's retry.
   Implementation: the entry records `pendingUntilMs = max(old deadlines)` and
   `updatesInFlight`; `register` while `updatesInFlight > 0` or `now < pendingUntilMs`
   creates the handle already closed. A closed handle still works for fenced commands and
   for the first unfenced attempt; only retries after an unknown outcome are refused.
4. A failed `updateJob` (proven not applied: 4xx before the change, or 429/503) still
   leaves the watermark in place. We cannot always distinguish "not applied" from "unknown",
   and over-closing is the safe side.
5. The entry with a pending invalidation is not removed on `release` until `pendingUntilMs`
   passes, so a re-activation shortly after release is still closed.

Failure cases handled:

| # | Case | Handled by |
|---|------|------------|
| S1 | `updateJob(timeout)` on activation 1, retry of activation 1's unfenced fail | watermark closes gen 1 (as today) |
| S2 | Activation 2 of the same key already received when activation 1's timeout is changed | watermark covers all generations ≤ latest |
| S3 | Activation 2 arrives while the `updateJob` is in flight | `updatesInFlight > 0` → registered closed |
| S4 | Shortened timeout expires the job, it is re-activated as gen 2, then gen 1's retry would fire | gen 1 closed by watermark; gen 2 registered closed while `now < pendingUntilMs` |
| S5 | `updateJob` response lost (unknown outcome) | invalidation happened before send; never rolled back |
| S6 | `updateJob` rejected | stays closed (rule 4) |
| S7 | Timeout *extended* | same handling: deadline unknown → closed. Documented trade-off |
| S8 | `updateJob` that changes only `retries` | no invalidation (`changeset.timeout` absent) |
| S9 | Job settled and released, then the update lands later | entry kept until `pendingUntilMs` (rule 5) |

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
   (`enrichActivatedJob`) registers on enrichment; a raw job never enriched has no handle
   and fails closed (no unfenced retry), matching today's "no deadline → no retry".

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
| T8 | Raw job from manual `activateJobs` never enriched | no handle → fail closed |

Alternatives considered:

- **Register at dispatch (status quo).** Misses T1, T3 and the queue wait.
- **Register on the thread.** The registry would be per-thread (R1 again) and need message
  passing per check. Rejected.
- **Drop queued jobs whose deadline is near.** Changes delivery behaviour (the job would
  time out unhandled) for a retry-policy concern. Rejected; rule 3 only limits retries.

### 3.4 Fail-closed summary

`mayRetryUnfenced` returns `false` when: no handle; registry dropped; key evicted;
generation not latest; generation ≤ watermark; registered during a pending invalidation;
deadline missing; `now >= deadline - margin`; margin invalid (existing rule).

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
| R3-batch | `updateJobsBatchOperation` with a timeout change | every open handle on the client closed |
| R4-reactivation | K activated by worker A, then by worker B | A's retry refused, B's allowed |
| R5-two-clients | same K on two clients, update on one | other client still retries within original deadline (documents the limit) |
| R6-configure | `configure()` to another address between activation and retry | not retried |
| R7-sweep | 10 000 activations, handlers throw without settling, advance clock past deadlines | registry size returns to 0; evicted key not retried |
| R8-key-forms | register as string, check as `bigint` / branded key | same entry |
| class: every activation path registers | parameterized over Promise, Threaded, Effect, `enrichActivatedJob` | each job object carries a handle before the handler starts |
| class: every job command uses the registry | parameterized over all `isJobCommandOperation` methods | stale probe comes from the registry |

### 4.2 Sticky invalidation (area 2)

| Test | Setup | Expect |
|------|-------|--------|
| S1 | modify timeout, then own fail resets | not retried |
| S2 | gen 2 of K received, then gen 1's handler modifies timeout | gen 2 and gen 1 not retried |
| S3 | `updateJob` held open by fetch stub; gen 2 activated meanwhile | gen 2 registered closed |
| S4 | timeout shortened, clock advanced, K re-activated as gen 2 within `pendingUntilMs` | gen 1 and gen 2 not retried; gen 3 after `pendingUntilMs` retried |
| S5 | `updateJob` response is a reset | still closed |
| S6 | `updateJob` 400 | still closed |
| S7 | timeout extended | closed (documented) |
| S9 | job released, then re-activated before `pendingUntilMs` | new gen closed |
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
| T8 | manual raw job | no handle, not retried |
| register-before-queue | spy: registry `register` called before `_jobQueue.push` | true for every job |

### 4.4 Regression guards kept

- Existing `executeJobCommand` tests (deadline cutoff, margin, stale probe) stay unchanged:
  the registry plugs into the existing probe.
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
