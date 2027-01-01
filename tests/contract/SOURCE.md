# Vendored Camunda contract traces

Source: https://github.com/camunda/orchestration-cluster-api-ada/tree/ff462c8e29d82caa2adb63f47a019b50fb284bf7/spec

Pinned commit: `ff462c8e29d82caa2adb63f47a019b50fb284bf7` (`main`). Adds the SDK defaults contract
(`spec/defaults.json` and its `defaults` trace) and the `falcon_link` and `transport_pool`
machines to the earlier `auth`, `poll`, `initiation`, `slots`, `backpressure`, `rpc_gate`,
`lease`, `retry`, `http_gate`, `handler` and `settle` machines.

- `traces/*.json` — `spec/traces/*.json`, byte-for-byte.
- `schema.json` — `spec/schema.json`, byte-for-byte.
- `defaults.json` — `spec/defaults.json`, byte-for-byte.

Never edit these by hand. To update, re-download every file from a newer pinned commit and
update the SHA above:

```sh
SHA=<commit>
for f in auth backpressure defaults falcon_link handler http_gate initiation lease poll retry rpc_gate settle slots transport_pool; do
  gh api "repos/camunda/orchestration-cluster-api-ada/contents/spec/traces/$f.json?ref=$SHA" \
    -H 'Accept: application/vnd.github.raw' > tests/contract/traces/$f.json
done
gh api "repos/camunda/orchestration-cluster-api-ada/contents/spec/schema.json?ref=$SHA" \
  -H 'Accept: application/vnd.github.raw' > tests/contract/schema.json
gh api "repos/camunda/orchestration-cluster-api-ada/contents/spec/defaults.json?ref=$SHA" \
  -H 'Accept: application/vnd.github.raw' > tests/contract/defaults.json
```

`tests/contract-traces.test.ts` replays every file against `src/runtime/contractKernel.ts`.
Cases that fail for a tracked reason are on its reviewed `KNOWN_FAILURES` list and run as
`it.fails`, so they must be removed from the list once the kernel catches up.

`defaults.json` is replayed against this SDK's real configuration (hydrated config, a
constructed job worker, the client's HTTP gate) through an adapter that maps each Ada key onto
this SDK's config schema. Ada keys this SDK does not support, and single cases where it
deliberately diverges, are reviewed exceptions in the adapter, each linked to its issue.
Every trace file has an adapter: `EXEMPT_FILES` is empty.

`tests/contract-kernel-call-sites.test.ts` checks that the runtime calls the kernel machines, so a
green replay covers the decisions the SDK really makes.
