# Vendored Camunda contract traces

Source: https://github.com/camunda/orchestration-cluster-api-ada/tree/d9f9bb04f4169495fab79ff06b3e465b7def2b3b/spec

Pinned commit: `d9f9bb04f4169495fab79ff06b3e465b7def2b3b` (`main`, includes
https://github.com/camunda/orchestration-cluster-api-ada/pull/26 — generation-tagged HTTP
permits — https://github.com/camunda/orchestration-cluster-api-ada/pull/33 — AIMD tuning
for Camunda 8 routine backpressure — and the `settle` (job-command settle lifecycle,
https://github.com/camunda/orchestration-cluster-api-ada/issues/62) and `handler` machines).

- `traces/*.json` — `spec/traces/*.json`, byte-for-byte.
- Exception: `traces/http_gate.json` is vendored from
  `93ff2983e509a2a20c79807ab04f1176e564d3b3` (Ada `main`, with the Rust SDK #203
  recovery-window rules and `floorBackoff`), for the http_gate kernel adoption in
  https://github.com/camunda/orchestration-cluster-api-js/issues/1052. `traces/backpressure.json`
  is byte-identical at both commits. The rest of the corpus moves to a newer pin in
  https://github.com/camunda/orchestration-cluster-api-js/issues/1050.
- `schema.json` — `spec/schema.json` from `93ff2983e509a2a20c79807ab04f1176e564d3b3`,
  byte-for-byte, so it describes the refreshed `http_gate` trace (new state fields and the
  `floorBackoff` event).

Never edit these by hand. To update, re-download every file from a newer pinned commit and
update the SHA above:

```sh
SHA=<commit>
for f in backpressure handler http_gate lease retry rpc_gate settle slots; do
  gh api "repos/camunda/orchestration-cluster-api-ada/contents/spec/traces/$f.json?ref=$SHA" \
    -H 'Accept: application/vnd.github.raw' > tests/contract/traces/$f.json
done
gh api "repos/camunda/orchestration-cluster-api-ada/contents/spec/schema.json?ref=$SHA" \
  -H 'Accept: application/vnd.github.raw' > tests/contract/schema.json
```

`tests/contract-traces.test.ts` replays every file against `src/runtime/contractKernel.ts`.
