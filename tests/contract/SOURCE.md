# Vendored Camunda contract traces

Source: https://github.com/camunda/orchestration-cluster-api-ada/tree/6a6d02dfdb4e98f94da21632442550f809ba86de/spec

Pinned commit: `6a6d02dfdb4e98f94da21632442550f809ba86de` (`main`, includes
https://github.com/camunda/orchestration-cluster-api-ada/pull/26 — generation-tagged HTTP
permits — and https://github.com/camunda/orchestration-cluster-api-ada/pull/33 — AIMD tuning
for Camunda 8 routine backpressure).

- `traces/*.json` — `spec/traces/*.json`, byte-for-byte.
- `schema.json` — `spec/schema.json`, byte-for-byte.

Never edit these by hand. To update, re-download every file from a newer pinned commit and
update the SHA above:

```sh
SHA=<commit>
for f in backpressure http_gate lease retry rpc_gate slots; do
  gh api "repos/camunda/orchestration-cluster-api-ada/contents/spec/traces/$f.json?ref=$SHA" \
    -H 'Accept: application/vnd.github.raw' > tests/contract/traces/$f.json
done
gh api "repos/camunda/orchestration-cluster-api-ada/contents/spec/schema.json?ref=$SHA" \
  -H 'Accept: application/vnd.github.raw' > tests/contract/schema.json
```

`tests/contract-traces.test.ts` replays every file against `src/runtime/contractKernel.ts`.
