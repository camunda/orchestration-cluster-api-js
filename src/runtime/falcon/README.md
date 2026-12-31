# Falcon (Nano job push transport): internal notes

> [!WARNING]
> **Experimental. Not intended for production, and not supported in production.**
> Falcon is for internal testing against Nano only. It may change or be removed in any release without notice.
> It targets the **latest Nano server only**: there is no compatibility with older Nano releases, and no capability probe for them.
> Keep it out of the user-facing docs (`README.md`, `documentation/`). Its public surfaces carry `@experimental` TSDoc,
> and its config keys are `internal: true` in `src/runtime/configSchema.ts`, so they are left out of `CONFIG_REFERENCE.md`.

This file is for people and agents testing or changing Falcon. Update it in the same PR whenever Falcon behaviour changes.

## What it is

Job workers created with `createJobWorker` receive jobs over one of two transports:

- **REST** (default): long-polling `activateJobs`. Works on every Camunda 8 server.
- **Falcon**: jobs are pushed over a single WebSocket per client. Only Nano servers offer it.
  - Completions, failures and errors travel over the same socket. Exceptions are listed under "What stays on REST" below.
  - A job command settles when Nano's correlated `commandResult` arrives, not when it is sent. The worker's slot is held until then, as on REST.
  - The handler API, `maxParallelJobs` capacity, and `stop()` / `stopGracefully()` behave the same on both transports.
  - A client streams one subscription per job type, so create one worker per job type per client.

Code map:

| File | Role |
| ---- | ---- |
| `selection.ts` | Transport selection per client (`rest` / `auto` / `falcon`), the topology probe, background re-probing, the REST-only rules, and endpoint-bound credentials |
| `transport.ts` | `FalconTransport`: socket, handshake, subscribe and credit frames, the job command frames, heartbeat, reconnect, and the `unsupported()` REST fallback |
| `jobStream.ts` | `client.openJobStream()`, the low-level multi-type stream with caller-owned credits |
| `errors.ts` | `ConnectTimeoutError`, `FalconUnavailableError`, `MalformedFrameError`, `SubmissionTimeoutError` |
| `../jobWorker.ts` | Worker integration: `_restOnlyReason`, `_falconStillEligible`, `_onClientReconfigured`, credit return |

The wire protocol is defined by Nano: `server/crates/nano-falcon-protocol/src/lib.rs` (`ClientFrame` / `ServerFrame`) in https://github.com/nanobpm/nano-bpm. Check new frame fields against it.

## Selecting the transport

`CAMUNDA_WORKER_TRANSPORT` (internal config key):

| Value    | Behaviour |
| -------- | --------- |
| `rest`   | Default. Always long-poll over REST. No probe request. |
| `auto`   | Probe the server once per client with `GET /v2/topology`. If it advertises a Falcon endpoint (`nano.falconPath`), all of the client's job workers stream over Falcon. A 2xx answer without `nano.falconPath` (a Camunda 8 server) is definitive: workers use REST and the topology isn't probed again. If the probe itself fails (network error, timeout, non-2xx status, or a 2xx body that can't be read or parsed), workers use REST for now, the reason is logged (`falcon.unavailable: topology probe failed (…); re-probing in the background`), and the client re-probes the topology in the background with the same backoff as connect retries. Workers created while the probe is in flight wait for its result. If the WebSocket can't be opened, or the handshake doesn't finish within `CAMUNDA_FALCON_CONNECT_TIMEOUT_MS` (default 30 s), workers fall back to REST. After a failed probe or connect the fallback isn't permanent: the client keeps re-probing in the background with jittered, capped exponential backoff (at most 30 s between attempts) and moves its REST workers to Falcon once it connects. If the client is reconfigured (mode, endpoint, credentials or TLS) while workers are on REST, the background loop stops and closes any socket it opened. |
| `falcon` | Always use Falcon at `/falcon`, with no REST fallback. A failed connect or a handshake timeout is logged and retried with backoff until it connects or `stopAllWorkers()` is called; meanwhile the worker reports `'pending'`. Failures a retry can't fix stop the worker from starting: credentials can't be obtained, the gateway rejects the upgrade with 401/403, or there is no WebSocket implementation. The 401/403 is only visible with the `ws` package; browsers and Node's built-in WebSocket hide the upgrade status, so there an auth rejection is retried like any other connect failure. |

`worker.transport` reports the transport a worker actually uses (`'pending'`, `'rest'` or `'falcon'`), so a test harness can detect a run that silently fell back to REST.

```ts
const client = createCamundaClient({
  config: { CAMUNDA_WORKER_TRANSPORT: 'auto' },
});
const worker = client.createJobWorker({
  jobType: 'payment',
  jobHandler: async (job) => job.complete(),
});
console.log(worker.transport); // 'pending', then 'rest' or 'falcon'
```

## Rules to preserve

These are settled decisions, mostly from the Falcon review rounds (`tests/falcon-*.test.ts`). Don't change them without a reason.

- **Command outcomes.**
  - A 429 or 503 reply re-sends the command over REST, under the REST retry policy, with the same payload and lease token.
  - Any other 4xx rejects with that `status`. Anything else (3xx, 500, 502, 504, …) also sets `outcomeUnknown: true`.
  - A dropped link, or no reply within 30 s, rejects with `outcomeUnknown: true`. No automatic `failJob` follows (see #753 in the tests).
  - With `CAMUNDA_SDK_RETRY_UNKNOWN_OUTCOME=true`, a `completeJob` or `failJob` in flight on a dropped link is re-sent over REST instead (`restResendSafe`), under the job-command retry and lease rules. It is never counted as a confirmed completion. If the resend fails or is refused (the client's endpoint changed), the error keeps `outcomeUnknown: true`. `throwJobError` is never re-sent, and nothing is re-sent after a reply timeout.
  - The contract kernel makes these decisions (`mapFrame`, `settleStep`, `settleOnLinkLoss`, `restResendSafe`; Ada `falcon_link.json`). Don't add status checks to `transport.ts`.
- **Protocol errors end the link.** A frame that can't be decoded, or that lacks a required field (`corr`, `status`, a job's or a completed instance's identity, a credit count), closes the socket and starts the reconnect loop; commands in flight on it have an unknown outcome. This also applies to a late frame nothing waits for any more; a complete late frame is ignored. A well-formed frame of an unknown type is ignored, so Nano can add advisory frames.
- **Backpressure gate.** A pushed job counts as a healthy activation on the client's HTTP gate, as a REST activation does, unless `configure()` has since moved the client off the endpoint the socket was opened against. Job-command and create results never move the gate. Nano sends no activation-error frame.
- **Leases (`withLease: true`).**
  - Any Nano that advertises `nano.falconPath` supports leased activation; there's no separate flag.
  - The subscription asks for leases, each pushed job carries its `jobLeaseToken`, and every command echoes it, so a superseded activation can't settle the job.
  - A leased job pushed without a token is never handled; it is re-activated after its timeout.
- **Credits.** Workers grant one credit per free slot and never exceed `maxParallelJobs`. After `stop()` no new credits are granted. Jobs the server pushes anyway are not handled; they become available again after their job timeout. Stopping one worker removes its subscription but leaves the shared socket open; `stopAllWorkers()` closes it.
- **Credentials are bound to the endpoint.** The upgrade request carries the same auth headers as REST calls (Node only; browsers can't set WebSocket headers). If `configure()` changes the endpoint while a connect is pending, credentials are not sent to the new endpoint over the stale socket.
- **Reconfiguration.** `configure()` re-checks eligibility (`_falconStillEligible`). Under `falcon`, a worker that is no longer eligible is stopped instead of running pushed jobs with stale settings. A change of the resolved tenant scope is not an eligibility change: the worker re-sends `subscribe` with the new tenants on the same socket.
- **Tenants.** Workers and `openJobStream()` subscriptions send `tenantIds` / `tenantFilter` (options → `CAMUNDA_TENANT_IDS` → default tenant) on every subscribe, so reconnects replay them.
- **Reconnects.** A dropped socket reconnects and re-subscribes every type with exactly its outstanding credits. The reconnect loop runs on the contract kernel's link supervisor (`linkStep` in `src/runtime/contractKernel.ts`, Ada `falcon_link.json`): an equal-jitter backoff doubling from 250 ms to a 30 s cap, a logged give-up (`falcon.reconnect: giving up …`) after 6 failed reconnects, then a re-dial every 30 s until the server answers. A link that stays up for 5 s resets the backoff.
- **Lazy loading.** The Falcon code is loaded with a lazy `import()` only when a worker selects it, and `ws` is an optional peer dependency, so REST-only applications don't ship or load it.

## What stays on REST

Job-command fields (`completeJob` `result` / `businessId`, `failJob` `retryBackOff` / `variables`, `throwError` `variables`) and tenant scopes travel over Falcon since https://github.com/camunda/orchestration-cluster-api-js/issues/1090.

- **Values a Falcon frame can't encode** (`unsupported(extra)` in `transport.ts` routes the whole command to REST, payload intact): an unknown `result.type` or result sub-field, an ad-hoc `activateElements` entry without `elementId`, element `variables` that aren't a plain object or contain values the engine `Value` encoding can't carry (unsafe integers, `toJSON` hooks, class instances, …), a fractional `retryBackOff`, or a non-string `businessId`. Keep these on REST rather than guessing a mapping: Falcon and REST must activate the same values.
- **Validation.** With request validation on, every job command uses REST. With response validation on (`res:` other than `none`), workers use REST, because pushed jobs would skip validation.
- **Job updates.** `job.modifyJobTimeout()` and `job.modifyRetries()` always use REST; Falcon has no frame for them.
- **Threaded job workers** always use REST.
- **Custom TLS** (mTLS or a custom CA) needs the optional `ws` package: the built-in WebSocket can't carry client certificates. Without `ws`, or in a browser, these clients use REST under `auto` and fail to start under `falcon`.

## WebSocket runtime

Falcon uses the global `WebSocket` of browsers, Deno, Bun and Node 22+. On runtimes without one, install `ws`. Without either, selecting Falcon fails with `FalconUnavailableError`, and `auto` falls back to REST. With custom TLS on Node, `ws` is used with the same CA, client certificate, key and passphrase as the REST requests.

## Low-level job stream

`client.openJobStream()` is for a host that schedules one capacity across several job types itself. It opens one Falcon socket on which the host subscribes to any number of job types and grants credits itself. It is independent of `CAMUNDA_WORKER_TRANSPORT`.

```ts
const stream = await client.openJobStream();
if (stream.transport === 'unavailable') {
  console.log(stream.unavailableReason); // keep your own activateJobs loop
} else {
  const payment = stream.subscribe({
    type: 'payment',
    timeout: 30_000,
    withLease: stream.leaseSupported,
    onJob: async (job) => {
      await job.complete({ paid: true });
      payment.grant(1); // the freed slot goes back to 'payment'
    },
  });
  const shipping = stream.subscribe({ type: 'shipping', timeout: 30_000 });
  payment.grant(2);
  shipping.grant(1);
  for await (const job of shipping) {
    await job.complete();
    shipping.revoke(); // pause 'shipping' without closing the socket
    break;
  }
  stream.close();
}
```

- **Availability.** `openJobStream()` never rejects for a server without Falcon. `stream.transport` is either `'falcon'`, or `'unavailable'` with `stream.unavailableReason`: no Falcon endpoint, the connection failed, or custom TLS without `ws`.
- **Caller-owned credits.** A subscription starts with `credits` (default 0) and is never replenished automatically. A push without an outstanding credit is not delivered, so the granted budget is never exceeded.
- **Revoke and unsubscribe.** `sub.revoke()` resets the subscription's server-side credits to 0. `sub.unsubscribe()` also removes the subscription and ends its iterator. One subscription per job type per stream.
- **Jobs** are the same objects a worker handler gets, with the same command rules.
- **Leases.** `withLease: true` needs `stream.leaseSupported`; otherwise `subscribe` throws.

Both code samples here mirror the `ReadmeWorkerTransport` and `ReadmeJobStream` regions of `examples/readme.ts`, which are type-checked.
