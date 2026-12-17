# Vendored Camunda contract traces

Source: https://github.com/camunda/orchestration-cluster-api-ada/tree/93ff2983e509a2a20c79807ab04f1176e564d3b3/spec

Pinned commit: `93ff2983e509a2a20c79807ab04f1176e564d3b3` (`main`). Adds the `auth`
(client-scoped auth backoff), `poll` (activation pacing) and `initiation` (call-class routing,
initiation limiter, fail-fast backpressure) machines to the earlier `slots`, `backpressure`,
`rpc_gate`, `lease`, `retry`, `http_gate`, `handler` and `settle` machines.

- `traces/*.json` — `spec/traces/*.json`, byte-for-byte.

Exception: `traces/retry.json` is pinned to the newer commit
`93ff2983e509a2a20c79807ab04f1176e564d3b3`, for the non-idempotent "outcome unknown" cases
and the `retryUnknownOutcome` opt-in
(https://github.com/camunda/orchestration-cluster-api-ada/issues/87,
https://github.com/camunda/orchestration-cluster-api-js/issues/1051). The full re-vendor of
every file to one commit is tracked in
https://github.com/camunda/orchestration-cluster-api-js/issues/1026.
- `schema.json` — `spec/schema.json`, byte-for-byte.

Never edit these by hand. To update, re-download every file from a newer pinned commit and
update the SHA above:

```sh
SHA=<commit>
for f in auth backpressure handler http_gate initiation lease poll retry rpc_gate settle slots; do
  gh api "repos/camunda/orchestration-cluster-api-ada/contents/spec/traces/$f.json?ref=$SHA" \
    -H 'Accept: application/vnd.github.raw' > tests/contract/traces/$f.json
done
gh api "repos/camunda/orchestration-cluster-api-ada/contents/spec/schema.json?ref=$SHA" \
  -H 'Accept: application/vnd.github.raw' > tests/contract/schema.json
```

`tests/contract-traces.test.ts` replays every file against `src/runtime/contractKernel.ts`.
Cases that fail for a tracked reason are on its reviewed `KNOWN_FAILURES` list and run as
`it.fails`, so they must be removed from the list once the kernel catches up.
