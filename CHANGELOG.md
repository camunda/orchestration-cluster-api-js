> **This file is no longer updated.** Release notes for later versions are on
> [GitHub Releases](https://github.com/camunda/orchestration-cluster-api-js/releases):
> releases no longer commit to the release branch (camunda/sdk-infra#157).

# [11.0.0-alpha.51](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.50...v11.0.0-alpha.51) (2026-12-17)


### Features

* add bring-your-own authProvider option ([#999](https://github.com/camunda/orchestration-cluster-api-js/issues/999)) ([b047efc](https://github.com/camunda/orchestration-cluster-api-js/commit/b047efc0099a8f5a888f16599fb4e0d90d895d03)), closes [#4](https://github.com/camunda/orchestration-cluster-api-js/issues/4) [#4](https://github.com/camunda/orchestration-cluster-api-js/issues/4)
* fail fast on 429/503 for initiating calls with a typed backpressure error ([#1027](https://github.com/camunda/orchestration-cluster-api-js/issues/1027)) ([579f91d](https://github.com/camunda/orchestration-cluster-api-js/commit/579f91ddbf4b9a2c5a903d67f2ba61f1c5880810)), closes [#1023](https://github.com/camunda/orchestration-cluster-api-js/issues/1023)
* **worker:** back off per client on 401/403 job activation ([#1005](https://github.com/camunda/orchestration-cluster-api-js/issues/1005)) ([680eb27](https://github.com/camunda/orchestration-cluster-api-js/commit/680eb271c1583bbdbb4fda202b9052f34a28baf9)), closes [#964](https://github.com/camunda/orchestration-cluster-api-js/issues/964)

# [11.0.0-alpha.50](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.49...v11.0.0-alpha.50) (2026-12-16)


### Features

* **falcon:** support leased activation over Falcon ([#1020](https://github.com/camunda/orchestration-cluster-api-js/issues/1020)) ([3be7586](https://github.com/camunda/orchestration-cluster-api-js/commit/3be7586e9e8cf33c85c5338d782698ff53b2f93e))

# [11.0.0-alpha.49](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.48...v11.0.0-alpha.49) (2026-12-16)


### Bug Fixes

* **config:** redact URL userinfo in every config value of the redacted copy ([#1001](https://github.com/camunda/orchestration-cluster-api-js/issues/1001)) ([3ebce3d](https://github.com/camunda/orchestration-cluster-api-js/commit/3ebce3de925afb21bb8e33162656f94088e859ca)), closes [#987](https://github.com/camunda/orchestration-cluster-api-js/issues/987)

# [11.0.0-alpha.48](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.47...v11.0.0-alpha.48) (2026-12-16)


### Performance Improvements

* skip stack capture for retryable 429/503 attempts ([#1004](https://github.com/camunda/orchestration-cluster-api-js/issues/1004)) ([d17df2e](https://github.com/camunda/orchestration-cluster-api-js/commit/d17df2ee824491544dae6bc72ad6a5e7d04fe2da)), closes [#989](https://github.com/camunda/orchestration-cluster-api-js/issues/989) [#989](https://github.com/camunda/orchestration-cluster-api-js/issues/989)

# [11.0.0-alpha.47](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.46...v11.0.0-alpha.47) (2026-12-16)


### Features

* add example coverage for getCase ([#996](https://github.com/camunda/orchestration-cluster-api-js/issues/996)) ([6e3d54e](https://github.com/camunda/orchestration-cluster-api-js/commit/6e3d54ebfdf2cad528c5aa6c0cb2483f62c3a8f2)), closes [#990](https://github.com/camunda/orchestration-cluster-api-js/issues/990) [#988](https://github.com/camunda/orchestration-cluster-api-js/issues/988)

# [11.0.0-alpha.46](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.45...v11.0.0-alpha.46) (2026-12-15)


### Performance Improvements

* serialise request bodies once per call under backpressure retries ([#981](https://github.com/camunda/orchestration-cluster-api-js/issues/981)) ([4f3b0c5](https://github.com/camunda/orchestration-cluster-api-js/commit/4f3b0c58a6faf0ae2f898fd17a02db3d3bd65864)), closes [#974](https://github.com/camunda/orchestration-cluster-api-js/issues/974)

# [11.0.0-alpha.45](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.44...v11.0.0-alpha.45) (2026-12-15)


### Features

* split spec metadata into operations and schemas so it tree-shakes ([#978](https://github.com/camunda/orchestration-cluster-api-js/issues/978)) ([26f5652](https://github.com/camunda/orchestration-cluster-api-js/commit/26f56522317b686fa6ffed878487c37a0e2c45a7)), closes [#975](https://github.com/camunda/orchestration-cluster-api-js/issues/975)

# [11.0.0-alpha.44](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.43...v11.0.0-alpha.44) (2026-12-14)


### Features

* export component schemas and parameter docs in ./spec-metadata ([#969](https://github.com/camunda/orchestration-cluster-api-js/issues/969)) ([4475abe](https://github.com/camunda/orchestration-cluster-api-js/commit/4475abe55bd7b3eeebc1643d7ad3bd9353e093cf)), closes [#967](https://github.com/camunda/orchestration-cluster-api-js/issues/967)

# [11.0.0-alpha.43](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.42...v11.0.0-alpha.43) (2026-12-13)


### Bug Fixes

* **redaction:** make the truncation cut exact at the cap boundary ([#943](https://github.com/camunda/orchestration-cluster-api-js/issues/943)) ([1365513](https://github.com/camunda/orchestration-cluster-api-js/commit/1365513154f75b347ae314ca8da4781e57e7cb2c)), closes [#937](https://github.com/camunda/orchestration-cluster-api-js/issues/937) [#937](https://github.com/camunda/orchestration-cluster-api-js/issues/937)
* trim REST address trailing slashes in linear time ([#948](https://github.com/camunda/orchestration-cluster-api-js/issues/948)) ([901c04e](https://github.com/camunda/orchestration-cluster-api-js/commit/901c04e62de401803dc884d0cb217e75f80454be)), closes [#945](https://github.com/camunda/orchestration-cluster-api-js/issues/945) [#28](https://github.com/camunda/orchestration-cluster-api-js/issues/28) [#29](https://github.com/camunda/orchestration-cluster-api-js/issues/29) [28/#29](https://github.com/camunda/orchestration-cluster-api-js/issues/29)
* vendor typed-env to drop its invalid sideEffects manifest ([#945](https://github.com/camunda/orchestration-cluster-api-js/issues/945)) ([fbfdd23](https://github.com/camunda/orchestration-cluster-api-js/commit/fbfdd230d4c98a6b9a24d5f07ddc2bffdb055df2)), closes [#665](https://github.com/camunda/orchestration-cluster-api-js/issues/665)

# [11.0.0-alpha.42](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.41...v11.0.0-alpha.42) (2026-12-12)


### Bug Fixes

* **effect:** pass the job deadline to Effect worker job commands ([#917](https://github.com/camunda/orchestration-cluster-api-js/issues/917)) ([27f9e10](https://github.com/camunda/orchestration-cluster-api-js/commit/27f9e10e3a5b272753c2d23eaf282a4fa560e4b7)), closes [#782](https://github.com/camunda/orchestration-cluster-api-js/issues/782)


### Features

* camunda/orchestration-cluster-api-js[#942](https://github.com/camunda/orchestration-cluster-api-js/issues/942) issue-942 (recovered delivery) ([#946](https://github.com/camunda/orchestration-cluster-api-js/issues/946)) ([5343889](https://github.com/camunda/orchestration-cluster-api-js/commit/5343889a1b2a67653257b4643ac9e81e3747c76d))

# [11.0.0-alpha.41](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.40...v11.0.0-alpha.41) (2026-12-12)


### Features

* **effect:** expose Metrics and Tracing on the Effect surface ([#936](https://github.com/camunda/orchestration-cluster-api-js/issues/936)) ([045e199](https://github.com/camunda/orchestration-cluster-api-js/commit/045e1997f997d3f51df8f22addc9e1ff8b0e9b33)), closes [#470](https://github.com/camunda/orchestration-cluster-api-js/issues/470)

# [11.0.0-alpha.40](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.39...v11.0.0-alpha.40) (2026-12-12)


### Features

* camunda/orchestration-cluster-api-js[#853](https://github.com/camunda/orchestration-cluster-api-js/issues/853) issue-853 (recovered delivery) ([#928](https://github.com/camunda/orchestration-cluster-api-js/issues/928)) ([43b5f50](https://github.com/camunda/orchestration-cluster-api-js/commit/43b5f5071e85ae977d09a04cddcb5fb2542a1540))

# [11.0.0-alpha.39](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.38...v11.0.0-alpha.39) (2026-12-12)


### Features

* camunda/orchestration-cluster-api-js[#791](https://github.com/camunda/orchestration-cluster-api-js/issues/791) issue-791 (recovered delivery) ([#929](https://github.com/camunda/orchestration-cluster-api-js/issues/929)) ([7a62aea](https://github.com/camunda/orchestration-cluster-api-js/commit/7a62aea55419827518e93a8af0c733bddebf8384))

# [11.0.0-alpha.38](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.37...v11.0.0-alpha.38) (2026-12-12)


### Features

* **effect:** Config-sourced client layer (layerFromConfig) for /effect ([#935](https://github.com/camunda/orchestration-cluster-api-js/issues/935)) ([1d2f1d8](https://github.com/camunda/orchestration-cluster-api-js/commit/1d2f1d88af96045f25c0b4693da2075b3c39e704))

# [11.0.0-alpha.37](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.36...v11.0.0-alpha.37) (2026-12-12)


### Bug Fixes

* resolve eventual poll default from client config, not process.env ([#925](https://github.com/camunda/orchestration-cluster-api-js/issues/925)) ([958989b](https://github.com/camunda/orchestration-cluster-api-js/commit/958989bf10a23c4aeb3f74a51bd2b4fc60140657)), closes [#821](https://github.com/camunda/orchestration-cluster-api-js/issues/821)


### Features

* camunda/orchestration-cluster-api-js[#740](https://github.com/camunda/orchestration-cluster-api-js/issues/740) issue-740 (recovered delivery) ([#930](https://github.com/camunda/orchestration-cluster-api-js/issues/930)) ([43e6352](https://github.com/camunda/orchestration-cluster-api-js/commit/43e6352152682fcf4bc5f547ae85dbe0d98ffc80))

# [11.0.0-alpha.36](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.35...v11.0.0-alpha.36) (2026-12-12)


### Bug Fixes

* accept RFC 3339 offsets in generated zod date-time schemas ([#919](https://github.com/camunda/orchestration-cluster-api-js/issues/919)) ([a39e5e9](https://github.com/camunda/orchestration-cluster-api-js/commit/a39e5e9b40320ef4f23569feeaeb5d7fd923c59a)), closes [#595](https://github.com/camunda/orchestration-cluster-api-js/issues/595)
* cancel abandoned response bodies that an interceptor partially read ([#924](https://github.com/camunda/orchestration-cluster-api-js/issues/924)) ([8e1094e](https://github.com/camunda/orchestration-cluster-api-js/commit/8e1094e1e3ad9e98fb07b1166cfa6049c21f2e73)), closes [#896](https://github.com/camunda/orchestration-cluster-api-js/issues/896) [#896](https://github.com/camunda/orchestration-cluster-api-js/issues/896) [#896](https://github.com/camunda/orchestration-cluster-api-js/issues/896)
* **falcon:** bound stalled transport selection and test rotation cleanup ([#923](https://github.com/camunda/orchestration-cluster-api-js/issues/923)) ([6f782e6](https://github.com/camunda/orchestration-cluster-api-js/commit/6f782e670c009890767568f5ed011169a02b10d8)), closes [#846](https://github.com/camunda/orchestration-cluster-api-js/issues/846) [#846](https://github.com/camunda/orchestration-cluster-api-js/issues/846)
* **falcon:** treat 504 and other non-503 5xx job-command acks as outcome-unknown ([#926](https://github.com/camunda/orchestration-cluster-api-js/issues/926)) ([53fdbbb](https://github.com/camunda/orchestration-cluster-api-js/commit/53fdbbb988415f2e4736ce0bc005e99895e44188)), closes [#916](https://github.com/camunda/orchestration-cluster-api-js/issues/916)
* **gen:** honour optional requestBody in client and facade signatures ([#920](https://github.com/camunda/orchestration-cluster-api-js/issues/920)) ([b026c0e](https://github.com/camunda/orchestration-cluster-api-js/commit/b026c0ef95cf2b9af601973cbb3b141c3e86e425)), closes [#393](https://github.com/camunda/orchestration-cluster-api-js/issues/393)


### Features

* camunda/orchestration-cluster-api-js[#818](https://github.com/camunda/orchestration-cluster-api-js/issues/818) issue-818 (recovered delivery) ([#922](https://github.com/camunda/orchestration-cluster-api-js/issues/922)) ([8f20569](https://github.com/camunda/orchestration-cluster-api-js/commit/8f20569dff4f95a9f395da41a85d46025f5f2890))
* **worker:** support multiple tenant ids for job activation ([#918](https://github.com/camunda/orchestration-cluster-api-js/issues/918)) ([71995e4](https://github.com/camunda/orchestration-cluster-api-js/commit/71995e4470b1951ede088a31109d1d6325a9a496)), closes [#180](https://github.com/camunda/orchestration-cluster-api-js/issues/180) [#180](https://github.com/camunda/orchestration-cluster-api-js/issues/180)

# [11.0.0-alpha.35](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.34...v11.0.0-alpha.35) (2026-12-10)


### Bug Fixes

* fail a request whose credential lookup fails instead of sending it unauthenticated ([#909](https://github.com/camunda/orchestration-cluster-api-js/issues/909)) ([e9e0aef](https://github.com/camunda/orchestration-cluster-api-js/commit/e9e0aef062dc277a5c5c85f96969b3004ffc8bb0))

# [11.0.0-alpha.34](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.33...v11.0.0-alpha.34) (2026-12-09)


### Bug Fixes

* pass caller abort signal in fetch init so cancellation survives GC ([#882](https://github.com/camunda/orchestration-cluster-api-js/issues/882)) ([3ad58cd](https://github.com/camunda/orchestration-cluster-api-js/commit/3ad58cd4265378e604ac1f5a813541c9d1ca143b)), closes [#879](https://github.com/camunda/orchestration-cluster-api-js/issues/879)

# [11.0.0-alpha.33](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.32...v11.0.0-alpha.33) (2026-12-09)


### Features

* add example coverage for searchCases ([#881](https://github.com/camunda/orchestration-cluster-api-js/issues/881)) ([6b295a0](https://github.com/camunda/orchestration-cluster-api-js/commit/6b295a058967eb633e8df67fa61360fb9cba4955))

# [11.0.0-alpha.32](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.31...v11.0.0-alpha.32) (2026-12-08)


### Bug Fixes

* replace polynomial-ReDoS regexes in PEM splitting and base64 padding ([#878](https://github.com/camunda/orchestration-cluster-api-js/issues/878)) ([b4d508c](https://github.com/camunda/orchestration-cluster-api-js/commit/b4d508c57ef2f4dad99193162cccc1e994141eb2)), closes [#877](https://github.com/camunda/orchestration-cluster-api-js/issues/877)


### Features

* **falcon:** carry mTLS / custom CA on the WebSocket via ws ([#874](https://github.com/camunda/orchestration-cluster-api-js/issues/874)) ([943cad6](https://github.com/camunda/orchestration-cluster-api-js/commit/943cad658fdc2591537be3ca53dbabbff383cc8f)), closes [#873](https://github.com/camunda/orchestration-cluster-api-js/issues/873)
* **worker:** add settle and handler contract machines and route job-command settle through the kernel ([#876](https://github.com/camunda/orchestration-cluster-api-js/issues/876)) ([55c9948](https://github.com/camunda/orchestration-cluster-api-js/commit/55c99482e1fe3c042525fe0fe352357475a032af)), closes [#875](https://github.com/camunda/orchestration-cluster-api-js/issues/875)

# [11.0.0-alpha.31](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.30...v11.0.0-alpha.31) (2026-12-07)


### Features

* **falcon:** configurable connect timeout and retry with backoff ([#861](https://github.com/camunda/orchestration-cluster-api-js/issues/861)) ([7ec242c](https://github.com/camunda/orchestration-cluster-api-js/commit/7ec242cfbe20a928bfaab11608db41d06961be3a)), closes [#860](https://github.com/camunda/orchestration-cluster-api-js/issues/860)

# [11.0.0-alpha.30](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.29...v11.0.0-alpha.30) (2026-12-07)


### Bug Fixes

* send no request body for schemaless-body operations ([#863](https://github.com/camunda/orchestration-cluster-api-js/issues/863)) ([83c0bdd](https://github.com/camunda/orchestration-cluster-api-js/commit/83c0bddb731c6c8b5d1c672d65bb6c1b5efe0736)), closes [#862](https://github.com/camunda/orchestration-cluster-api-js/issues/862)

# [11.0.0-alpha.29](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.28...v11.0.0-alpha.29) (2026-12-07)


### Bug Fixes

* let thrown errors carry fail options and job.complete carry businessId ([#858](https://github.com/camunda/orchestration-cluster-api-js/issues/858)) ([ccb686a](https://github.com/camunda/orchestration-cluster-api-js/commit/ccb686a917f02b4706974ff8c501a553ff433efe)), closes [#856](https://github.com/camunda/orchestration-cluster-api-js/issues/856)

# [11.0.0-alpha.28](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.27...v11.0.0-alpha.28) (2026-12-07)


### Bug Fixes

* apply mTLS and custom CA via an undici dispatcher ([#838](https://github.com/camunda/orchestration-cluster-api-js/issues/838)) ([0998108](https://github.com/camunda/orchestration-cluster-api-js/commit/09981083e4d4a4f3313e21f7f64198be0a155c64)), closes [#platform](https://github.com/camunda/orchestration-cluster-api-js/issues/platform) [#836](https://github.com/camunda/orchestration-cluster-api-js/issues/836) [#784](https://github.com/camunda/orchestration-cluster-api-js/issues/784)
* **auth:** port stable/10 credential-redaction hardening to main ([#840](https://github.com/camunda/orchestration-cluster-api-js/issues/840)) ([bf1d1a4](https://github.com/camunda/orchestration-cluster-api-js/commit/bf1d1a4a2ff8bea8376c8c63bd9e0f9fa40ac342)), closes [#820](https://github.com/camunda/orchestration-cluster-api-js/issues/820)
* resolve CodeQL ReDoS, shell-injection, workflow-permissions and tooling alerts ([#850](https://github.com/camunda/orchestration-cluster-api-js/issues/850)) ([edd0b4d](https://github.com/camunda/orchestration-cluster-api-js/commit/edd0b4d6e6d1bf1a2f37849b027533ce2e8e0e71))


### Features

* add the Falcon job-worker transport behind a lazy import ([#844](https://github.com/camunda/orchestration-cluster-api-js/issues/844)) ([d90c254](https://github.com/camunda/orchestration-cluster-api-js/commit/d90c2543b6a4b9769b218efb01d5a087741425f6)), closes [#843](https://github.com/camunda/orchestration-cluster-api-js/issues/843)
* **auth:** add static bearer token auth strategy (BEARER) ([#842](https://github.com/camunda/orchestration-cluster-api-js/issues/842)) ([5d1c634](https://github.com/camunda/orchestration-cluster-api-js/commit/5d1c6341090f71403901d8448b5fa1be23225b52)), closes [#841](https://github.com/camunda/orchestration-cluster-api-js/issues/841)
* **tls:** warn on weak mtls keys and document cnsa 1.0 guidance ([#852](https://github.com/camunda/orchestration-cluster-api-js/issues/852)) ([f24379f](https://github.com/camunda/orchestration-cluster-api-js/commit/f24379f3596ce950b794ea8703dad3235b982d75)), closes [#851](https://github.com/camunda/orchestration-cluster-api-js/issues/851)

# [11.0.0-alpha.27](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.26...v11.0.0-alpha.27) (2026-12-02)


### Features

* **runtime:** extract the contract kernel and replay the golden traces ([#817](https://github.com/camunda/orchestration-cluster-api-js/issues/817)) ([bf55abc](https://github.com/camunda/orchestration-cluster-api-js/commit/bf55abc116df1fc5fbff964347b6a646d8f9940f)), closes [#772](https://github.com/camunda/orchestration-cluster-api-js/issues/772) [#772](https://github.com/camunda/orchestration-cluster-api-js/issues/772)

# [11.0.0-alpha.26](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.25...v11.0.0-alpha.26) (2026-12-02)


### Bug Fixes

* **runtime:** keep a dead worker thread from stranding tasks or permits ([#771](https://github.com/camunda/orchestration-cluster-api-js/issues/771)) ([114ea0f](https://github.com/camunda/orchestration-cluster-api-js/commit/114ea0f59d60a31b885d7ac426a40b1140ccba3b)), closes [#769](https://github.com/camunda/orchestration-cluster-api-js/issues/769)


### Features

* add example coverage for getVariableHistoryItem ([#770](https://github.com/camunda/orchestration-cluster-api-js/issues/770)) ([a184503](https://github.com/camunda/orchestration-cluster-api-js/commit/a1845036091fcda3709a35c539e2dec4d57d1c29))

# [11.0.0-alpha.25](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.24...v11.0.0-alpha.25) (2026-12-01)


### Bug Fixes

* **auth:** keep mTLS key material and opaque-body credentials out of HTTP telemetry ([#799](https://github.com/camunda/orchestration-cluster-api-js/issues/799)) ([25221ac](https://github.com/camunda/orchestration-cluster-api-js/commit/25221acbfe4fa64cdabebe85cec3d13caf34d860)), closes [#784](https://github.com/camunda/orchestration-cluster-api-js/issues/784) [#784](https://github.com/camunda/orchestration-cluster-api-js/issues/784)

# [11.0.0-alpha.24](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.23...v11.0.0-alpha.24) (2026-12-01)


### Bug Fixes

* redact in linear time and cover every OAuth telemetry field ([#800](https://github.com/camunda/orchestration-cluster-api-js/issues/800)) ([340e109](https://github.com/camunda/orchestration-cluster-api-js/commit/340e10951e40753ad6e42944415a068dd6f1c7dd)), closes [#792](https://github.com/camunda/orchestration-cluster-api-js/issues/792)


### Features

* **spec-metadata:** expose per-operation cli command naming ([#802](https://github.com/camunda/orchestration-cluster-api-js/issues/802)) ([4a144b7](https://github.com/camunda/orchestration-cluster-api-js/commit/4a144b738420738ebf4e7aaea315d3c63da8c5bc)), closes [#796](https://github.com/camunda/orchestration-cluster-api-js/issues/796)

# [11.0.0-alpha.23](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.22...v11.0.0-alpha.23) (2026-12-01)


### Bug Fixes

* **auth:** redact secrets by value in every encoding, in Node and browser ([#781](https://github.com/camunda/orchestration-cluster-api-js/issues/781)) ([922e93a](https://github.com/camunda/orchestration-cluster-api-js/commit/922e93a93d95c269f922f01c17591645f9ecc4d5))


### Features

* export the bundler spec metadata as ./spec-metadata ([#798](https://github.com/camunda/orchestration-cluster-api-js/issues/798)) ([3fd5d49](https://github.com/camunda/orchestration-cluster-api-js/commit/3fd5d49bfa188f03dafd7b4ef3500f753cedf9c3)), closes [#795](https://github.com/camunda/orchestration-cluster-api-js/issues/795)
* **operations:** add queryParams and buildOperationRequest to the operation map ([#794](https://github.com/camunda/orchestration-cluster-api-js/issues/794)) ([903ed22](https://github.com/camunda/orchestration-cluster-api-js/commit/903ed223783269e4d17aa57e1d40d6ca594c9d6b)), closes [#793](https://github.com/camunda/orchestration-cluster-api-js/issues/793)

# [11.0.0-alpha.22](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.21...v11.0.0-alpha.22) (2026-11-30)


### Bug Fixes

* **auth:** keep the client secret out of HTTP telemetry and harden redaction ([#775](https://github.com/camunda/orchestration-cluster-api-js/issues/775)) ([a5dcafe](https://github.com/camunda/orchestration-cluster-api-js/commit/a5dcafe2386e5d6235841f9c5d7cd359c1ac3858)), closes [#774](https://github.com/camunda/orchestration-cluster-api-js/issues/774)

# [11.0.0-alpha.21](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.20...v11.0.0-alpha.21) (2026-11-30)


### Bug Fixes

* **worker:** per-activation terminal state machine for job commands ([#766](https://github.com/camunda/orchestration-cluster-api-js/issues/766)) ([5fe5433](https://github.com/camunda/orchestration-cluster-api-js/commit/5fe54335492899ad24663d4741f9df2f60daaa8f)), closes [#753](https://github.com/camunda/orchestration-cluster-api-js/issues/753)

# [11.0.0-alpha.20](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.19...v11.0.0-alpha.20) (2026-11-30)


### Features

* export operation metadata map via ./operations subpath ([#779](https://github.com/camunda/orchestration-cluster-api-js/issues/779)) ([ab96afe](https://github.com/camunda/orchestration-cluster-api-js/commit/ab96afea6a04fdbc3288b40d45e2836e5a43dd2f)), closes [#777](https://github.com/camunda/orchestration-cluster-api-js/issues/777)

# [11.0.0-alpha.19](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.18...v11.0.0-alpha.19) (2026-11-30)


### Features

* **worker:** skip automatic failJob when the handler already sent a terminal command ([#754](https://github.com/camunda/orchestration-cluster-api-js/issues/754)) ([5435dfe](https://github.com/camunda/orchestration-cluster-api-js/commit/5435dfe53392804cceb787d1aa7e3f1e369bcec3)), closes [#753](https://github.com/camunda/orchestration-cluster-api-js/issues/753)

# [11.0.0-alpha.18](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.17...v11.0.0-alpha.18) (2026-11-30)


### Bug Fixes

* **auth:** keep the raw token-fetch error out of CamundaAuthError.cause ([#761](https://github.com/camunda/orchestration-cluster-api-js/issues/761)) ([de4c630](https://github.com/camunda/orchestration-cluster-api-js/commit/de4c630fe673f9e1c59971619584c5b411b04fec)), closes [#756](https://github.com/camunda/orchestration-cluster-api-js/issues/756)

# [11.0.0-alpha.17](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.16...v11.0.0-alpha.17) (2026-11-30)


### Features

* **worker:** fence job-command retries by lease token ([#749](https://github.com/camunda/orchestration-cluster-api-js/issues/749)) ([e683f9c](https://github.com/camunda/orchestration-cluster-api-js/commit/e683f9cd73876f38a8dab102630f3d788739d404)), closes [#744](https://github.com/camunda/orchestration-cluster-api-js/issues/744) [#744](https://github.com/camunda/orchestration-cluster-api-js/issues/744) [#744](https://github.com/camunda/orchestration-cluster-api-js/issues/744)

# [11.0.0-alpha.16](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.15...v11.0.0-alpha.16) (2026-11-29)


### Bug Fixes

* **auth:** harden the oauth token disk cache against other local users ([#733](https://github.com/camunda/orchestration-cluster-api-js/issues/733)) ([46e3468](https://github.com/camunda/orchestration-cluster-api-js/commit/46e3468cfb23feec9f9edfa6fb1e8273dc2eab78)), closes [#732](https://github.com/camunda/orchestration-cluster-api-js/issues/732) [#732](https://github.com/camunda/orchestration-cluster-api-js/issues/732)
* **secret:** prevent subclasses and proxies from bypassing redaction ([#745](https://github.com/camunda/orchestration-cluster-api-js/issues/745)) ([c652f5a](https://github.com/camunda/orchestration-cluster-api-js/commit/c652f5adaab21e2c763925aebeafa21bd2ac9906)), closes [#738](https://github.com/camunda/orchestration-cluster-api-js/issues/738)

# [11.0.0-alpha.15](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.14...v11.0.0-alpha.15) (2026-11-29)


### Features

* hold credentials in an opaque Secret type ([#731](https://github.com/camunda/orchestration-cluster-api-js/issues/731)) ([b292296](https://github.com/camunda/orchestration-cluster-api-js/commit/b2922965cd3aefa6ed51ca3553f2f76f93b5e413)), closes [#private](https://github.com/camunda/orchestration-cluster-api-js/issues/private) [#730](https://github.com/camunda/orchestration-cluster-api-js/issues/730)

# [11.0.0-alpha.14](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.13...v11.0.0-alpha.14) (2026-11-28)


### Bug Fixes

* **worker:** retry job commands only when not applied; no failJob after unknown outcome ([#728](https://github.com/camunda/orchestration-cluster-api-js/issues/728)) ([6b001f7](https://github.com/camunda/orchestration-cluster-api-js/commit/6b001f72201f19349ffe5d1ae87d7895fc78b987)), closes [#727](https://github.com/camunda/orchestration-cluster-api-js/issues/727)

# [11.0.0-alpha.13](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.12...v11.0.0-alpha.13) (2026-11-28)


### Bug Fixes

* **backpressure:** generation-tagged permits; ceil(16×0.7)=12 ([#726](https://github.com/camunda/orchestration-cluster-api-js/issues/726)) ([ab51f72](https://github.com/camunda/orchestration-cluster-api-js/commit/ab51f7207cd24667b2db9833d155f6b218a86e7d))

# [11.0.0-alpha.12](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.11...v11.0.0-alpha.12) (2026-11-25)


### Features

* add example coverage for searchVariableHistory ([#720](https://github.com/camunda/orchestration-cluster-api-js/issues/720)) ([5511478](https://github.com/camunda/orchestration-cluster-api-js/commit/5511478b7d47d5a45bbfc445595314a63f13efd4)), closes [#687](https://github.com/camunda/orchestration-cluster-api-js/issues/687)

# [11.0.0-alpha.11](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.10...v11.0.0-alpha.11) (2026-11-23)


### Bug Fixes

* **ci:** regenerate backports without credentials, push via a path-checked patch ([#653](https://github.com/camunda/orchestration-cluster-api-js/issues/653)) ([84c2dae](https://github.com/camunda/orchestration-cluster-api-js/commit/84c2dae49762cf2f0fc2dd80170535c674a432bd))

# [11.0.0-alpha.10](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.9...v11.0.0-alpha.10) (2026-11-21)


### Features

* **ci:** guard the public API surface with committed API Extractor reports ([#703](https://github.com/camunda/orchestration-cluster-api-js/issues/703)) ([7b93953](https://github.com/camunda/orchestration-cluster-api-js/commit/7b93953c0f690ad20157ec02e62c11d476593bd0)), closes [#platform](https://github.com/camunda/orchestration-cluster-api-js/issues/platform) [#700](https://github.com/camunda/orchestration-cluster-api-js/issues/700)

# [11.0.0-alpha.9](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.8...v11.0.0-alpha.9) (2026-11-21)


### Features

* inject default tenant per union-variant body shape (Closes [#704](https://github.com/camunda/orchestration-cluster-api-js/issues/704)) ([#705](https://github.com/camunda/orchestration-cluster-api-js/issues/705)) ([af1c2b1](https://github.com/camunda/orchestration-cluster-api-js/commit/af1c2b1e258be4bd1088a820ac6bda14ff26df47))

# [11.0.0-alpha.8](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.7...v11.0.0-alpha.8) (2026-11-20)


### Bug Fixes

* send the default tenant on tenant-scoped commands ([#648](https://github.com/camunda/orchestration-cluster-api-js/issues/648)) ([ae666f4](https://github.com/camunda/orchestration-cluster-api-js/commit/ae666f4ba313e9716c534c9f444f6db5ab18a7c2)), closes [#647](https://github.com/camunda/orchestration-cluster-api-js/issues/647)

# [11.0.0-alpha.7](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.6...v11.0.0-alpha.7) (2026-11-19)


### Features

* send attributable user-agent on rest and oauth requests ([#694](https://github.com/camunda/orchestration-cluster-api-js/issues/694)) ([8574a8c](https://github.com/camunda/orchestration-cluster-api-js/commit/8574a8c904795ee3d5e0bc7f4ae83d4085f1e2d3)), closes [#693](https://github.com/camunda/orchestration-cluster-api-js/issues/693) [#platform](https://github.com/camunda/orchestration-cluster-api-js/issues/platform) [#693](https://github.com/camunda/orchestration-cluster-api-js/issues/693) [#platform](https://github.com/camunda/orchestration-cluster-api-js/issues/platform)

# [11.0.0-alpha.6](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.5...v11.0.0-alpha.6) (2026-11-19)


### Bug Fixes

* stop default-tenant injection from mutating the caller's request ([#688](https://github.com/camunda/orchestration-cluster-api-js/issues/688)) ([fd1b8b3](https://github.com/camunda/orchestration-cluster-api-js/commit/fd1b8b3e1f8a29d5bdd36d3f42946fa57f428d55)), closes [#687](https://github.com/camunda/orchestration-cluster-api-js/issues/687)

# [11.0.0-alpha.5](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.4...v11.0.0-alpha.5) (2026-11-18)


### Bug Fixes

* derive support-log redaction from the configuration schema ([#623](https://github.com/camunda/orchestration-cluster-api-js/issues/623)) ([c582531](https://github.com/camunda/orchestration-cluster-api-js/commit/c58253150639cbb6af080c95ec420922dbd28db0)), closes [#615](https://github.com/camunda/orchestration-cluster-api-js/issues/615)
* fail the job when it cannot be dispatched to a thread ([#627](https://github.com/camunda/orchestration-cluster-api-js/issues/627)) ([b8211ea](https://github.com/camunda/orchestration-cluster-api-js/commit/b8211ea06ef90d4f4562524bd9617c50c2f082b3)), closes [#622](https://github.com/camunda/orchestration-cluster-api-js/issues/622)
* log validation failures without job variable content ([#626](https://github.com/camunda/orchestration-cluster-api-js/issues/626)) ([7b99159](https://github.com/camunda/orchestration-cluster-api-js/commit/7b991597af83a9c6e4f27f553597bb1660baeddd)), closes [#619](https://github.com/camunda/orchestration-cluster-api-js/issues/619)
* redact credentials from silly-level HTTP body previews ([#625](https://github.com/camunda/orchestration-cluster-api-js/issues/625)) ([d55f885](https://github.com/camunda/orchestration-cluster-api-js/commit/d55f8854c05c482736114c9a05769029a1d178f5)), closes [#617](https://github.com/camunda/orchestration-cluster-api-js/issues/617) [#644](https://github.com/camunda/orchestration-cluster-api-js/issues/644) [#641](https://github.com/camunda/orchestration-cluster-api-js/issues/641)
* redact secrets when the config or client is stringified ([#624](https://github.com/camunda/orchestration-cluster-api-js/issues/624)) ([255de51](https://github.com/camunda/orchestration-cluster-api-js/commit/255de51fc14a13d34983df0a8fd52103f59f8cfb)), closes [#616](https://github.com/camunda/orchestration-cluster-api-js/issues/616)

# [11.0.0-alpha.4](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.3...v11.0.0-alpha.4) (2026-11-04)


### Features

* support lookupUserTask and typed expression tenantId ([#594](https://github.com/camunda/orchestration-cluster-api-js/issues/594)) ([33b9455](https://github.com/camunda/orchestration-cluster-api-js/commit/33b9455a1902c2ba59d2c09f668c34bdd1d7ef2a)), closes [camunda/camunda#67949](https://github.com/camunda/camunda/issues/67949)

# [11.0.0-alpha.3](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.2...v11.0.0-alpha.3) (2026-10-24)


### Bug Fixes

* honor path-level servers for cluster-admin operations (Closes [#573](https://github.com/camunda/orchestration-cluster-api-js/issues/573)) ([#574](https://github.com/camunda/orchestration-cluster-api-js/issues/574)) ([18c39f6](https://github.com/camunda/orchestration-cluster-api-js/commit/18c39f65c11551d280f778965c2dd0593afedfd7))

# [11.0.0-alpha.2](https://github.com/camunda/orchestration-cluster-api-js/compare/v11.0.0-alpha.1...v11.0.0-alpha.2) (2026-10-18)


### Bug Fixes

* **gen:** regenerate for nullable legacy result fields and batch filter docs ([5ed5550](https://github.com/camunda/orchestration-cluster-api-js/commit/5ed5550f2f4809e87cbc93e5c23278e0f3dab1e9))

# [11.0.0-alpha.1](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0...v11.0.0-alpha.1) (2026-10-13)


### Features

* begin SDK 11 development for Camunda server 8.11 ([8572329](https://github.com/camunda/orchestration-cluster-api-js/commit/8572329b9889ad3aea5d158cc70763030e0f3682))


### BREAKING CHANGES

* SDK major version bumped from 10 to 11

# [10.0.0-alpha.53](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.52...v10.0.0-alpha.53) (2026-10-09)


### Features

* draw runtime jitter from an injected, seedable RandomSource ([#548](https://github.com/camunda/orchestration-cluster-api-js/issues/548)) ([59c5f37](https://github.com/camunda/orchestration-cluster-api-js/commit/59c5f3720b5c054e90a618d3880693a78ae84082)), closes [camunda/sdk-infra#50](https://github.com/camunda/sdk-infra/issues/50) [camunda/sdk-infra#50](https://github.com/camunda/sdk-infra/issues/50)

# [10.0.0-alpha.52](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.51...v10.0.0-alpha.52) (2026-10-02)


### Features

* make the sdk tree-shakeable for bundler consumers ([#539](https://github.com/camunda/orchestration-cluster-api-js/issues/539)) ([2c25a1e](https://github.com/camunda/orchestration-cluster-api-js/commit/2c25a1ee65325984d6f30a50742563e06fca3ee4)), closes [#537](https://github.com/camunda/orchestration-cluster-api-js/issues/537) [#537](https://github.com/camunda/orchestration-cluster-api-js/issues/537) [#541](https://github.com/camunda/orchestration-cluster-api-js/issues/541) [#537](https://github.com/camunda/orchestration-cluster-api-js/issues/537)

# [10.0.0-alpha.51](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.50...v10.0.0-alpha.51) (2026-10-01)


### Features

* make the sdk bundleable for browsers via a #platform seam ([#538](https://github.com/camunda/orchestration-cluster-api-js/issues/538)) ([2270fd3](https://github.com/camunda/orchestration-cluster-api-js/commit/2270fd39b9fe1ad86816b95d7837faf30f162b13)), closes [#platform](https://github.com/camunda/orchestration-cluster-api-js/issues/platform) [#537](https://github.com/camunda/orchestration-cluster-api-js/issues/537) [#platform](https://github.com/camunda/orchestration-cluster-api-js/issues/platform) [#platform](https://github.com/camunda/orchestration-cluster-api-js/issues/platform) [#platform](https://github.com/camunda/orchestration-cluster-api-js/issues/platform) [#platform](https://github.com/camunda/orchestration-cluster-api-js/issues/platform) [#platform](https://github.com/camunda/orchestration-cluster-api-js/issues/platform) [#platform](https://github.com/camunda/orchestration-cluster-api-js/issues/platform)

# [10.0.0-alpha.50](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.49...v10.0.0-alpha.50) (2026-09-30)


### Features

* **config:** add CAMUNDA_REST_ADDRESS_EXACT to opt out of /v2 suffix ([#534](https://github.com/camunda/orchestration-cluster-api-js/issues/534)) ([2797790](https://github.com/camunda/orchestration-cluster-api-js/commit/27977905b38cebb1789d6724a6c7702d50bb8679)), closes [#499](https://github.com/camunda/orchestration-cluster-api-js/issues/499)

# [10.0.0-alpha.49](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.48...v10.0.0-alpha.49) (2026-09-29)


### Bug Fixes

* **docs:** restore the client method reference in the API docs ([#533](https://github.com/camunda/orchestration-cluster-api-js/issues/533)) ([72508ad](https://github.com/camunda/orchestration-cluster-api-js/commit/72508adf689fb2e5fd87f4e514bceb85102c98dd)), closes [#446](https://github.com/camunda/orchestration-cluster-api-js/issues/446)

# [10.0.0-alpha.48](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.47...v10.0.0-alpha.48) (2026-09-23)


### Bug Fixes

* stop the response fixture re-stamping a timestamp on every build ([#530](https://github.com/camunda/orchestration-cluster-api-js/issues/530)) ([7857c34](https://github.com/camunda/orchestration-cluster-api-js/commit/7857c34d647e70b96375f510951aa34386244c3b)), closes [#519](https://github.com/camunda/orchestration-cluster-api-js/issues/519) [#519](https://github.com/camunda/orchestration-cluster-api-js/issues/519)

# [10.0.0-alpha.47](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.46...v10.0.0-alpha.47) (2026-09-23)


### Features

* add example coverage for getClusterUpgradeStatus ([#527](https://github.com/camunda/orchestration-cluster-api-js/issues/527)) ([aa27b85](https://github.com/camunda/orchestration-cluster-api-js/commit/aa27b859481d91436957467ed2054cc52b05bb15))

# [10.0.0-alpha.46](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.45...v10.0.0-alpha.46) (2026-09-18)


### Bug Fixes

* send the job lease token under its renamed jobLeaseToken field ([#518](https://github.com/camunda/orchestration-cluster-api-js/issues/518)) ([5ed526b](https://github.com/camunda/orchestration-cluster-api-js/commit/5ed526bd31a74b246aaa31d655e2dde318b2afb3))

# [10.0.0-alpha.45](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.44...v10.0.0-alpha.45) (2026-09-15)


### Features

* **worker:** consume x-present-when marker — leaseToken dependent typing + withLease worker surface ([#514](https://github.com/camunda/orchestration-cluster-api-js/issues/514)) ([838de15](https://github.com/camunda/orchestration-cluster-api-js/commit/838de154893106deef17cb6dc698bbf7e026f11e)), closes [camunda/camunda#62777](https://github.com/camunda/camunda/issues/62777) [#513](https://github.com/camunda/orchestration-cluster-api-js/issues/513) [#513](https://github.com/camunda/orchestration-cluster-api-js/issues/513)

# [10.0.0-alpha.44](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.43...v10.0.0-alpha.44) (2026-09-10)


### Features

* regenerate and update agentInstance examples ([#501](https://github.com/camunda/orchestration-cluster-api-js/issues/501)) ([093ffca](https://github.com/camunda/orchestration-cluster-api-js/commit/093ffca9593205585e197daa07fdd8909009fde7))

# [10.0.0-alpha.43](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.42...v10.0.0-alpha.43) (2026-08-28)


### Features

* bind SDK cadence to the engine clock with createEngineClock ([#482](https://github.com/camunda/orchestration-cluster-api-js/issues/482)) ([8770212](https://github.com/camunda/orchestration-cluster-api-js/commit/8770212210097606b3400b8b98b6d2b452b1ff83)), closes [#450](https://github.com/camunda/orchestration-cluster-api-js/issues/450) [#450](https://github.com/camunda/orchestration-cluster-api-js/issues/450) [#467](https://github.com/camunda/orchestration-cluster-api-js/issues/467) [#474](https://github.com/camunda/orchestration-cluster-api-js/issues/474) [#476](https://github.com/camunda/orchestration-cluster-api-js/issues/476) [#477](https://github.com/camunda/orchestration-cluster-api-js/issues/477) [#479](https://github.com/camunda/orchestration-cluster-api-js/issues/479)

# [10.0.0-alpha.42](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.41...v10.0.0-alpha.42) (2026-08-27)


### Features

* add createTestClock and a Clock contract conformance suite ([#479](https://github.com/camunda/orchestration-cluster-api-js/issues/479)) ([5beea42](https://github.com/camunda/orchestration-cluster-api-js/commit/5beea4241d27b01194960bda3555874ec0258bef)), closes [#477](https://github.com/camunda/orchestration-cluster-api-js/issues/477) [#476](https://github.com/camunda/orchestration-cluster-api-js/issues/476) [#451](https://github.com/camunda/orchestration-cluster-api-js/issues/451) [#476](https://github.com/camunda/orchestration-cluster-api-js/issues/476) [#474](https://github.com/camunda/orchestration-cluster-api-js/issues/474)

# [10.0.0-alpha.41](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.40...v10.0.0-alpha.41) (2026-08-27)


### Features

* **clock:** expose the injected clock to job handlers as job.clock ([#476](https://github.com/camunda/orchestration-cluster-api-js/issues/476)) ([b59a829](https://github.com/camunda/orchestration-cluster-api-js/commit/b59a82927a6bf630f350ea5bc97680f55c349fe9))

# [10.0.0-alpha.40](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.39...v10.0.0-alpha.40) (2026-08-27)


### Features

* **clock:** resolve runtime cadence through the injected clock ([#474](https://github.com/camunda/orchestration-cluster-api-js/issues/474)) ([303d10d](https://github.com/camunda/orchestration-cluster-api-js/commit/303d10de1e092c6bb7aa5b95ef036eaba9a47f06))

# [10.0.0-alpha.39](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.38...v10.0.0-alpha.39) (2026-08-27)


### Bug Fixes

* **effect:** keep .paginate on the Effect client, as Streams ([#468](https://github.com/camunda/orchestration-cluster-api-js/issues/468)) ([b61cfbe](https://github.com/camunda/orchestration-cluster-api-js/commit/b61cfbe1b324b0a97bb1a77858c53c4de7156e37))

# [10.0.0-alpha.38](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.37...v10.0.0-alpha.38) (2026-08-27)


### Features

* **clock:** add the injected clock and wire the client injection point ([#467](https://github.com/camunda/orchestration-cluster-api-js/issues/467)) ([a9b9ae1](https://github.com/camunda/orchestration-cluster-api-js/commit/a9b9ae1db45dedb83c7e7850ac631e003adcabbb)), closes [#450](https://github.com/camunda/orchestration-cluster-api-js/issues/450) [#451](https://github.com/camunda/orchestration-cluster-api-js/issues/451)

# [10.0.0-alpha.37](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.36...v10.0.0-alpha.37) (2026-08-27)


### Bug Fixes

* **worker:** hand threaded handler modules to import() as file:// URLs ([#465](https://github.com/camunda/orchestration-cluster-api-js/issues/465)) ([8ef060e](https://github.com/camunda/orchestration-cluster-api-js/commit/8ef060e9ed39b33e5ef707520b8ced5d3713494e))

# [10.0.0-alpha.36](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.35...v10.0.0-alpha.36) (2026-08-27)


### Bug Fixes

* **examples:** update agent instance examples to the batched-history API ([#466](https://github.com/camunda/orchestration-cluster-api-js/issues/466)) ([cf1bcb4](https://github.com/camunda/orchestration-cluster-api-js/commit/cf1bcb4f32f9612ec69f96a6fa99ae207db38540))

# [10.0.0-alpha.35](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.34...v10.0.0-alpha.35) (2026-08-24)


### Features

* add example coverage for triggerClusterRebalance, getClusterRebalance, cancelClusterRebalance ([#455](https://github.com/camunda/orchestration-cluster-api-js/issues/455)) ([fe956ab](https://github.com/camunda/orchestration-cluster-api-js/commit/fe956ab6b42f8a2b7c44654b3434dcc22de3642d)), closes [#454](https://github.com/camunda/orchestration-cluster-api-js/issues/454)

# [10.0.0-alpha.34](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.33...v10.0.0-alpha.34) (2026-08-21)


### Features

* **runtime:** add .paginate() to every search operation ([#3](https://github.com/camunda/orchestration-cluster-api-js/issues/3)) ([#446](https://github.com/camunda/orchestration-cluster-api-js/issues/446)) ([fddb27c](https://github.com/camunda/orchestration-cluster-api-js/commit/fddb27c16410787912416309aa9de4e36057bf2c)), closes [Magikcraft/nano-bpm#954](https://github.com/Magikcraft/nano-bpm/issues/954)

# [10.0.0-alpha.33](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.32...v10.0.0-alpha.33) (2026-08-21)


### Features

* **examples:** add coverage for 7 runtime backup cluster-admin ops ([#448](https://github.com/camunda/orchestration-cluster-api-js/issues/448)) ([504821d](https://github.com/camunda/orchestration-cluster-api-js/commit/504821d3bc2b7edd69efe5ded47df0e0a926a275))


### Performance Improvements

* **test:** parallelize unit test files (~4x faster) ([#447](https://github.com/camunda/orchestration-cluster-api-js/issues/447)) ([0138e07](https://github.com/camunda/orchestration-cluster-api-js/commit/0138e0708ff29836cb96593fed7fed622d78eeab))

# [10.0.0-alpha.32](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.31...v10.0.0-alpha.32) (2026-08-20)


### Features

* **effect:** Effect-native job-worker surface ([#444](https://github.com/camunda/orchestration-cluster-api-js/issues/444)) ([754c096](https://github.com/camunda/orchestration-cluster-api-js/commit/754c09625a930ff6507e7a5f0e6f0a050f80175e)), closes [#437](https://github.com/camunda/orchestration-cluster-api-js/issues/437) [#438](https://github.com/camunda/orchestration-cluster-api-js/issues/438)

# [10.0.0-alpha.31](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.30...v10.0.0-alpha.31) (2026-08-20)


### Features

* **effect:** first-class Effect v4 surface, clean cut from experimental /fp ([#440](https://github.com/camunda/orchestration-cluster-api-js/issues/440)) ([04d2bd1](https://github.com/camunda/orchestration-cluster-api-js/commit/04d2bd1452e9196fb337deb2ecf50b3c5d179bf4)), closes [#437](https://github.com/camunda/orchestration-cluster-api-js/issues/437) [#437](https://github.com/camunda/orchestration-cluster-api-js/issues/437)


### BREAKING CHANGES

* **effect:** the experimental `/fp` subpath and its `fp-ts` optional peer are
removed. Migrate to `./effect` and install the optional `effect` (v4) peer; the
main `.` entry and its Promise-based API are unchanged.

# [10.0.0-alpha.30](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.29...v10.0.0-alpha.30) (2026-08-20)


### Features

* **examples:** add coverage for 7 cluster-admin backup/exporting ops ([#442](https://github.com/camunda/orchestration-cluster-api-js/issues/442)) ([fdc805d](https://github.com/camunda/orchestration-cluster-api-js/commit/fdc805d2877e02b3cb7c89038e05ac9325d76c6a)), closes [#429](https://github.com/camunda/orchestration-cluster-api-js/issues/429) [#441](https://github.com/camunda/orchestration-cluster-api-js/issues/441)

# [10.0.0-alpha.29](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.28...v10.0.0-alpha.29) (2026-08-18)


### Features

* add example coverage for restoreAsClusterAdmin, getClusterTopology ([#433](https://github.com/camunda/orchestration-cluster-api-js/issues/433)) ([fab79dc](https://github.com/camunda/orchestration-cluster-api-js/commit/fab79dc97b29c9dcc0c95f30833c832c690a0d6a)), closes [#432](https://github.com/camunda/orchestration-cluster-api-js/issues/432)

# [10.0.0-alpha.28](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.27...v10.0.0-alpha.28) (2026-08-14)


### Bug Fixes

* **examples:** group plannedChanges by physical tenant ([d494ce7](https://github.com/camunda/orchestration-cluster-api-js/commit/d494ce716fa83a6ef4d406dd77d9e0ffc0797f35))
* **examples:** group plannedChanges by physical tenant ([525c176](https://github.com/camunda/orchestration-cluster-api-js/commit/525c1760c6f9fe6f7ef0efb06fd6eefa95f2cc8d))


### Features

* **examples:** add cluster admin and history backup example coverage ([185071c](https://github.com/camunda/orchestration-cluster-api-js/commit/185071c9a62eb7d8cf24f903ca36d66342c4e2bf))

# [10.0.0-alpha.27](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.26...v10.0.0-alpha.27) (2026-08-12)


### Bug Fixes

* mark agent-definition test scaffolds as todo with void unused local ([5ec2940](https://github.com/camunda/orchestration-cluster-api-js/commit/5ec2940b008314794b3f2a2263fa5f57d07a1ca8))
* use it.skip instead of it.todo with a callback in test scaffolds ([f96e189](https://github.com/camunda/orchestration-cluster-api-js/commit/f96e189710b86fe4ecc414803d1bed507a89626f))


### Features

* add example coverage for getAgentDefinition, searchAgentDefinitions ([e596713](https://github.com/camunda/orchestration-cluster-api-js/commit/e5967130f963939762d6ccf7508fac94e0c2fe76))
* **examples:** add agent definition examples for getAgentDefinition and searchAgentDefinitions ([d613ac1](https://github.com/camunda/orchestration-cluster-api-js/commit/d613ac1069dbb253c6a91f900cb39ee94cef1eb7))

# [10.0.0-alpha.26](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.25...v10.0.0-alpha.26) (2026-08-10)


### Features

* **examples:** add searchOwnAuthorizations example coverage ([a3749c3](https://github.com/camunda/orchestration-cluster-api-js/commit/a3749c392e725957ad22d7627b2161a6a4866165))

# [10.0.0-alpha.25](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.24...v10.0.0-alpha.25) (2026-08-04)


### Bug Fixes

* **runtime:** back off job-worker activation retries on transport errors ([#411](https://github.com/camunda/orchestration-cluster-api-js/issues/411)) ([bccaabe](https://github.com/camunda/orchestration-cluster-api-js/commit/bccaabeffc995b30fcb83488538928e57c8de953))

# [10.0.0-alpha.24](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.23...v10.0.0-alpha.24) (2026-08-04)


### Bug Fixes

* **client:** reject transport errors regardless of throwOnError ([c1df143](https://github.com/camunda/orchestration-cluster-api-js/commit/c1df143fb001e7b2fb3e928c9c218e52b400a5e1)), closes [#405](https://github.com/camunda/orchestration-cluster-api-js/issues/405)
* remaining regressions from the @hey-api/openapi-ts 0.86.12 to 0.99.0 upgrade ([37d00cd](https://github.com/camunda/orchestration-cluster-api-js/commit/37d00cd8211af5938fb1ed5ae3320fe25b837a68))
* **types:** restore discriminators on JobResult and runtime instructions ([dcdf450](https://github.com/camunda/orchestration-cluster-api-js/commit/dcdf450a9ad6182ee6afdd5d5d12ab68b4a19253)), closes [#405](https://github.com/camunda/orchestration-cluster-api-js/issues/405)
* **validation:** validate path and query params, not just the request body ([5bc2c56](https://github.com/camunda/orchestration-cluster-api-js/commit/5bc2c56d92508cebef7bb43e04494d2f3972679e)), closes [#405](https://github.com/camunda/orchestration-cluster-api-js/issues/405)

# [10.0.0-alpha.23](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.22...v10.0.0-alpha.23) (2026-08-03)


### Bug Fixes

* **ci:** align the agent verify gate with the CI gates ([957083c](https://github.com/camunda/orchestration-cluster-api-js/commit/957083c96e14ad9012a5514f59ef0e147a1a4eba))
* **ci:** fail closed when the verify gate is empty ([35c6f05](https://github.com/camunda/orchestration-cluster-api-js/commit/35c6f059b021a4f688795e21994c9d9bac18da7c))
* **ci:** stop interpolating the issue body into an unquoted heredoc ([631ee22](https://github.com/camunda/orchestration-cluster-api-js/commit/631ee22057402027b543fe91904c561f2826b303))
* **ci:** tell the agent which commands actually gate its work ([de6e466](https://github.com/camunda/orchestration-cluster-api-js/commit/de6e4661794c6e3e2d80a7cf72efba76098c13f2))

# [10.0.0-alpha.22](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.21...v10.0.0-alpha.22) (2026-08-02)


### Bug Fixes

* **runtime:** reject transport errors instead of silently swallowing them ([#406](https://github.com/camunda/orchestration-cluster-api-js/issues/406)) ([3f84418](https://github.com/camunda/orchestration-cluster-api-js/commit/3f844183442649cfe2a8b8673e3c819b81337553)), closes [#405](https://github.com/camunda/orchestration-cluster-api-js/issues/405)

# [10.0.0-alpha.21](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.20...v10.0.0-alpha.21) (2026-08-02)


### Bug Fixes

* **worker:** buffer start() until the transport is ready ([ad4d37f](https://github.com/camunda/orchestration-cluster-api-js/commit/ad4d37f6eeadffb89532af351bd80d404ffc2fde))
* **worker:** buffer start() until the transport is ready ([708b544](https://github.com/camunda/orchestration-cluster-api-js/commit/708b544f79ffec9ef9060de0dea21ac8ecb2b207)), closes [#401](https://github.com/camunda/orchestration-cluster-api-js/issues/401)

# [10.0.0-alpha.20](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.19...v10.0.0-alpha.20) (2026-08-02)


### Bug Fixes

* **runtime:** keep node:worker_threads out of the public type surface ([685ee15](https://github.com/camunda/orchestration-cluster-api-js/commit/685ee15d86982251eb2c02ec3c01d809fc2eb9a9))

# [10.0.0-alpha.19](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.18...v10.0.0-alpha.19) (2026-07-31)


### Features

* add example coverage for getClusterStatus, getRestoreStatus ([ef02297](https://github.com/camunda/orchestration-cluster-api-js/commit/ef02297ee69b1da3346457ff12bbc82c12785332))
* **examples:** add getClusterStatus and getRestoreStatus examples ([b633b00](https://github.com/camunda/orchestration-cluster-api-js/commit/b633b00f71c4960b5620c56bc109cb41c527213e))

# [10.0.0-alpha.18](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.17...v10.0.0-alpha.18) (2026-07-27)


### Bug Fixes

* **gen:** derive semantic-key namespace helper types from alias primitive ([8889015](https://github.com/camunda/orchestration-cluster-api-js/commit/8889015ffc6ef4ec826c1379223ae5eb1465a8fd))
* **gen:** derive semantic-key namespace helper types from alias primitive ([db969a5](https://github.com/camunda/orchestration-cluster-api-js/commit/db969a51a1a334e0ed0cc2e63868aae161c08054))

# [10.0.0-alpha.17](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.16...v10.0.0-alpha.17) (2026-07-27)


### Bug Fixes

* **gen:** forward-compatible generation for @hey-api/openapi-ts 0.97 ([ef36a46](https://github.com/camunda/orchestration-cluster-api-js/commit/ef36a4654eedb7bae905bd56a0b4854d6bbe7ebc))
* **gen:** forward-compatible generation for @hey-api/openapi-ts 0.97 ([47c7713](https://github.com/camunda/orchestration-cluster-api-js/commit/47c77131da1b51dffebd4745913252697169e5ff))

# [10.0.0-alpha.16](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.15...v10.0.0-alpha.16) (2026-07-27)


### Bug Fixes

* **gen:** forward-compatible generation hooks for @hey-api/openapi-ts 0.96 ([2025d83](https://github.com/camunda/orchestration-cluster-api-js/commit/2025d8382d1a922c3bacd0ee946a57c551473270))
* **gen:** forward-compatible generation hooks for @hey-api/openapi-ts 0.96 ([cb1bddd](https://github.com/camunda/orchestration-cluster-api-js/commit/cb1bdddf72eb44abf35dcbc243fac19adbc52013))

# [10.0.0-alpha.15](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.14...v10.0.0-alpha.15) (2026-07-02)


### Bug Fixes

* change default CAMUNDA_SDK_LOG_LEVEL from 'error' to 'info' ([839b7ab](https://github.com/camunda/orchestration-cluster-api-js/commit/839b7abb95fee0e7802980802aa1117b2473486c)), closes [#274](https://github.com/camunda/orchestration-cluster-api-js/issues/274)

# [10.0.0-alpha.14](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.13...v10.0.0-alpha.14) (2026-07-01)


### Features

* add example coverage for getProcessInstanceWaitStateStatistics ([9fa53ca](https://github.com/camunda/orchestration-cluster-api-js/commit/9fa53ca512a266ed29b23ceec6ccc9199240e4c8)), closes [camunda/orchestration-cluster-api-js#300](https://github.com/camunda/orchestration-cluster-api-js/issues/300)

# [10.0.0-alpha.13](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.12...v10.0.0-alpha.13) (2026-06-28)


### Bug Fixes

* **client:** make generated fetch client work on Deno and Bun ([9260000](https://github.com/camunda/orchestration-cluster-api-js/commit/92600004f344a41d7ea5a5158484a98a440c2be3))
* **client:** sanitize SSE onRequest init and harden the compat hook ([12eff25](https://github.com/camunda/orchestration-cluster-api-js/commit/12eff25fadac6ce45ca28f2c469ccdeb878bf98d))

# [10.0.0-alpha.12](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.11...v10.0.0-alpha.12) (2026-06-18)


### Features

* regenerate src/gen for wait-state details union and job priority-updated state ([e0e8c8c](https://github.com/camunda/orchestration-cluster-api-js/commit/e0e8c8c7e30b88799ec17f1c061a21241648ee7d))
* regenerate src/gen for wait-state details union and job priority-updated state ([76c5f82](https://github.com/camunda/orchestration-cluster-api-js/commit/76c5f829efcf826ff180e3116c4bbf303254c2b6))

# [10.0.0-alpha.11](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.10...v10.0.0-alpha.11) (2026-06-11)


### Bug Fixes

* adopt upstream wait-state details union in example ([8f8603c](https://github.com/camunda/orchestration-cluster-api-js/commit/8f8603cd1ed445ab8062c15d525598a5c36084d4))
* adopt upstream wait-state details union in example ([07ed89c](https://github.com/camunda/orchestration-cluster-api-js/commit/07ed89c0eb2db17f7979ebd57c88983f8561a137))

# [10.0.0-alpha.10](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.9...v10.0.0-alpha.10) (2026-06-09)


### Bug Fixes

* apply eventual consistency only to first searchVariablesAsDto search ([29387b0](https://github.com/camunda/orchestration-cluster-api-js/commit/29387b0b478e0c9a4d1dd0eaaf82c0481be5ddd8))
* **deps:** bump camunda-schema-bundler to 2.4.3 for IterationId generation ([16a7c5d](https://github.com/camunda/orchestration-cluster-api-js/commit/16a7c5ddccc52b60b0dab3efc6048daaba687013))
* **deps:** bump camunda-schema-bundler to 2.4.3 for IterationId generation ([8a8cdae](https://github.com/camunda/orchestration-cluster-api-js/commit/8a8cdae5fe9327a991e9670e4aeb50c6d8591356))
* wait for all declared variables at the collection level for searchVariablesAsDto ([ba2f911](https://github.com/camunda/orchestration-cluster-api-js/commit/ba2f911e1d6254d25ac68c3ebfaa690ef0d9067a))


### Features

* add searchVariablesAsDto for DTO-driven typed variable maps ([52a544f](https://github.com/camunda/orchestration-cluster-api-js/commit/52a544fcc37f7ecc86fcfa153859baf6cf653b9b))
* add searchVariablesAsDto for DTO-driven typed variable maps ([67418f2](https://github.com/camunda/orchestration-cluster-api-js/commit/67418f2f9ccbdc8b535b82cb8a66ec77b66143e0))

# [10.0.0-alpha.9](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.8...v10.0.0-alpha.9) (2026-06-04)


### Bug Fixes

* pass author-association to community notification workflow ([82e7f6e](https://github.com/camunda/orchestration-cluster-api-js/commit/82e7f6e5b34c60d122b93a302c84dda1fc28f6f9))

# [10.0.0-alpha.8](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.7...v10.0.0-alpha.8) (2026-06-04)


### Features

* add Slack notifications for release failures and community events ([051e782](https://github.com/camunda/orchestration-cluster-api-js/commit/051e78230ce2a2eeda53bdc604a99a783e4b5caa))
* add Slack notifications for release failures and community events ([2981264](https://github.com/camunda/orchestration-cluster-api-js/commit/29812649034d2e961d65a7a80bd8bb2590e77dc1))

# [10.0.0-alpha.7](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.6...v10.0.0-alpha.7) (2026-05-18)


### Bug Fixes

* update docker-compose env vars for 8.10 config schema ([d343d56](https://github.com/camunda/orchestration-cluster-api-js/commit/d343d56a54d6b83246e3a2b26b6ce2469c2de77c))

# [10.0.0-alpha.6](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.5...v10.0.0-alpha.6) (2026-05-13)


### Features

* add example coverage for 4 new operations ([3a2c875](https://github.com/camunda/orchestration-cluster-api-js/commit/3a2c87577bcca87996cc77546216c68fb5124ec5))
* add example coverage for 4 new operations ([6d757a4](https://github.com/camunda/orchestration-cluster-api-js/commit/6d757a4be85ba733f07bcd08c1b6ae33aacd6c15))

# [10.0.0-alpha.5](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.4...v10.0.0-alpha.5) (2026-05-08)


### Features

* add agent instance example coverage ([8a0072d](https://github.com/camunda/orchestration-cluster-api-js/commit/8a0072d03cf426ea895863d7cbdd87178c2e7e2f))
* v10 migration — bundler 2.4.1, branded type examples, README ([dd4a714](https://github.com/camunda/orchestration-cluster-api-js/commit/dd4a7149682b89d1f8f9c0f627dfef5645b10ea7)), closes [#203](https://github.com/camunda/orchestration-cluster-api-js/issues/203) [#204](https://github.com/camunda/orchestration-cluster-api-js/issues/204)

# [10.0.0-alpha.4](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.3...v10.0.0-alpha.4) (2026-04-29)


### Bug Fixes

* **gen:** apply CAMUNDA_DEFAULT_TENANT_ID to activateJobs tenantIds ([fb7c661](https://github.com/camunda/orchestration-cluster-api-js/commit/fb7c661ba1f24dcfcfd738c6e344df09a2e2c52d))

# [10.0.0-alpha.3](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.2...v10.0.0-alpha.3) (2026-04-29)


### Bug Fixes

* **docker:** resolve ambiguous numberOfReplicas config ([ab81098](https://github.com/camunda/orchestration-cluster-api-js/commit/ab810980e7dc3b820f6630ba36b1e191e1dd04ae))
* getResource is now eventually consistent ([60d6c93](https://github.com/camunda/orchestration-cluster-api-js/commit/60d6c9398934cf5786d444d88472ec8198705ee5))

# [10.0.0-alpha.2](https://github.com/camunda/orchestration-cluster-api-js/compare/v10.0.0-alpha.1...v10.0.0-alpha.2) (2026-04-14)


### Bug Fixes

* update RELEASE.md with correct promotion procedure and troubleshooting ([10660be](https://github.com/camunda/orchestration-cluster-api-js/commit/10660be8743465c9cd5370af7eed3999972a0716))

# [10.0.0-alpha.1](https://github.com/camunda/orchestration-cluster-api-js/compare/v9.1.0-alpha.1...v10.0.0-alpha.1) (2026-04-14)


* feat!: bootstrap SDK 10.x for Camunda server 8.10 ([92c590f](https://github.com/camunda/orchestration-cluster-api-js/commit/92c590f77ba80b5b199b187f64515acead91a16e))


### BREAKING CHANGES

* SDK major version 10 tracks Camunda server minor 8.10.
This is a version-only breaking change to advance the alpha prerelease
series from 9.x to 10.x on main.

# [9.1.0-alpha.1](https://github.com/camunda/orchestration-cluster-api-js/compare/v9.0.0...v9.1.0-alpha.1) (2026-04-14)


### Bug Fixes

* add built-in defaults for maxParallelJobs and jobTimeoutMs in worker constructors ([58250b3](https://github.com/camunda/orchestration-cluster-api-js/commit/58250b3d798ad00b10335d4617cd8119e2c220a2)), closes [#145](https://github.com/camunda/orchestration-cluster-api-js/issues/145)
* add range constraint for main branch alpha prereleases ([7e35488](https://github.com/camunda/orchestration-cluster-api-js/commit/7e35488db4921ae10e883324c226665ecedd3af3))
* add range to stable branch config for semantic-release ordering ([3087736](https://github.com/camunda/orchestration-cluster-api-js/commit/3087736b786b48fef62810da9c884305ce2d2788))
* branch-aware release config — constrain stable branches with range ([5d3e751](https://github.com/camunda/orchestration-cluster-api-js/commit/5d3e751687d7347bb37827ce6c575325c83b1d13))
* document SDK major version creation workflow in MAINTAINER.md ([2b89502](https://github.com/camunda/orchestration-cluster-api-js/commit/2b8950221568b26564c05287173be2cc44c1962d))
* patch createWorker and createThreadedWorker to handle missing defaults ([5f9409c](https://github.com/camunda/orchestration-cluster-api-js/commit/5f9409ce9b3ee7051c08f8a72402ee278637ce2e))
* remove range from current stable branch to fix ERELEASEBRANCHES ([3b99176](https://github.com/camunda/orchestration-cluster-api-js/commit/3b99176e3fca61dac333fae8d6509dca40202da6))
* remove range from main prerelease branch config ([9e91aba](https://github.com/camunda/orchestration-cluster-api-js/commit/9e91aba7e425e6e2d7e48a25d4b5b8ec61cc479a))


### Features

* add example-app for SDK smoke testing ([b70cfda](https://github.com/camunda/orchestration-cluster-api-js/commit/b70cfda993101fb1578869f5622b0f8d8bf87a03))

# [8.9.0-alpha.40](https://github.com/camunda/orchestration-cluster-api-js/compare/v8.9.0-alpha.39...v8.9.0-alpha.40) (2026-04-14)


### Bug Fixes

* branch-aware release config — constrain stable branches with range ([5d3e751](https://github.com/camunda/orchestration-cluster-api-js/commit/5d3e751687d7347bb37827ce6c575325c83b1d13))

# [8.9.0-alpha.39](https://github.com/camunda/orchestration-cluster-api-js/compare/v8.9.0-alpha.38...v8.9.0-alpha.39) (2026-04-14)


### Bug Fixes

* add built-in defaults for maxParallelJobs and jobTimeoutMs in worker constructors ([58250b3](https://github.com/camunda/orchestration-cluster-api-js/commit/58250b3d798ad00b10335d4617cd8119e2c220a2)), closes [#145](https://github.com/camunda/orchestration-cluster-api-js/issues/145)
* add range constraint for main branch alpha prereleases ([7e35488](https://github.com/camunda/orchestration-cluster-api-js/commit/7e35488db4921ae10e883324c226665ecedd3af3))
* add range to stable branch config for semantic-release ordering ([3087736](https://github.com/camunda/orchestration-cluster-api-js/commit/3087736b786b48fef62810da9c884305ce2d2788))
* patch createWorker and createThreadedWorker to handle missing defaults ([5f9409c](https://github.com/camunda/orchestration-cluster-api-js/commit/5f9409ce9b3ee7051c08f8a72402ee278637ce2e))
* remove range from current stable branch to fix ERELEASEBRANCHES ([3b99176](https://github.com/camunda/orchestration-cluster-api-js/commit/3b99176e3fca61dac333fae8d6509dca40202da6))
* remove range from main prerelease branch config ([9e91aba](https://github.com/camunda/orchestration-cluster-api-js/commit/9e91aba7e425e6e2d7e48a25d4b5b8ec61cc479a))


### Features

* add example-app for SDK smoke testing ([b70cfda](https://github.com/camunda/orchestration-cluster-api-js/commit/b70cfda993101fb1578869f5622b0f8d8bf87a03))

# [8.9.0-alpha.38](https://github.com/camunda/orchestration-cluster-api-js/compare/v8.9.0-alpha.37...v8.9.0-alpha.38) (2026-04-13)


### Bug Fixes

* address PR review — fix misleading comment, add runtime enum tests ([83ca607](https://github.com/camunda/orchestration-cluster-api-js/commit/83ca607e22bc3383c3de603f2afa87b4a8fea1a1))
* remove invisible character in JSDoc, add exhaustive enum test ([a27df8d](https://github.com/camunda/orchestration-cluster-api-js/commit/a27df8d7786fff9711be5c9d4bfeb43a9115c51b))


### Features

* generate runtime enum value objects for type-safe validation ([4df78de](https://github.com/camunda/orchestration-cluster-api-js/commit/4df78de569f6db1c3ccc2015bebe1b87d19425a1)), closes [#127](https://github.com/camunda/orchestration-cluster-api-js/issues/127)

# [8.9.0-alpha.37](https://github.com/camunda/orchestration-cluster-api-js/compare/v8.9.0-alpha.36...v8.9.0-alpha.37) (2026-04-09)


### Bug Fixes

* fix for pull request finding ([e5f17cb](https://github.com/camunda/orchestration-cluster-api-js/commit/e5f17cb9d5c0ce73f6456018d9a27384597733b7))
* prefer deployResourcesFromFiles in API spec examples ([fc4eb38](https://github.com/camunda/orchestration-cluster-api-js/commit/fc4eb38ec1e20d053c67a55d06d8dc68bfb2ce91))

# [8.9.0-alpha.36](https://github.com/camunda/orchestration-cluster-api-js/compare/v8.9.0-alpha.35...v8.9.0-alpha.36) (2026-04-09)


### Bug Fixes

* address review comments on PR [#110](https://github.com/camunda/orchestration-cluster-api-js/issues/110) ([5a0eaf0](https://github.com/camunda/orchestration-cluster-api-js/commit/5a0eaf0dbd22437b9160f568f37a1215b0d0983d))

# [8.9.0-alpha.35](https://github.com/camunda/orchestration-cluster-api-js/compare/v8.9.0-alpha.34...v8.9.0-alpha.35) (2026-04-09)


### Bug Fixes

* address review comments on PR [#125](https://github.com/camunda/orchestration-cluster-api-js/issues/125) ([6e82793](https://github.com/camunda/orchestration-cluster-api-js/commit/6e82793e4d80a72cd7e7ea168299dcda7268673f))
* replace z.coerce.bigint() with z.coerce.number() for int64 fields ([b0b592a](https://github.com/camunda/orchestration-cluster-api-js/commit/b0b592ad57b3d3cdd9a6976c01107b922c4deeef)), closes [#124](https://github.com/camunda/orchestration-cluster-api-js/issues/124)

# [8.9.0-alpha.34](https://github.com/camunda/orchestration-cluster-api-js/compare/v8.9.0-alpha.33...v8.9.0-alpha.34) (2026-04-09)


### Bug Fixes

* add missing examples for all template methods (green) ([6fabac5](https://github.com/camunda/orchestration-cluster-api-js/commit/6fabac5bf3423037d4d7d05d9c176d0a45422b5c)), closes [#122](https://github.com/camunda/orchestration-cluster-api-js/issues/122)
* Update scripts/check-method-example-completeness.cjs ([8503c12](https://github.com/camunda/orchestration-cluster-api-js/commit/8503c120b65bf4002fbe153e1b790ed6e2342130))

# [8.9.0-alpha.33](https://github.com/camunda/orchestration-cluster-api-js/compare/v8.9.0-alpha.32...v8.9.0-alpha.33) (2026-04-09)


### Bug Fixes

* exclude union response schemas from VOID_RESPONSES set ([52c36ab](https://github.com/camunda/orchestration-cluster-api-js/commit/52c36abaacaf79398f47f35b4bbd28d25663ae17)), closes [#120](https://github.com/camunda/orchestration-cluster-api-js/issues/120)
* remove accidentally committed .tmp-clone gitlink ([9301965](https://github.com/camunda/orchestration-cluster-api-js/commit/9301965ce991135bff9dcc4301cc026c8fc92d4c))

# [8.9.0-alpha.32](https://github.com/camunda/orchestration-cluster-api-js/compare/v8.9.0-alpha.31...v8.9.0-alpha.32) (2026-04-09)


### Bug Fixes

* disable source links in TypeDoc markdown to prevent SHA churn ([6754e9c](https://github.com/camunda/orchestration-cluster-api-js/commit/6754e9c2739893501ad99efc27809dda25110129))

# [8.9.0-alpha.31](https://github.com/camunda/orchestration-cluster-api-js/compare/v8.9.0-alpha.30...v8.9.0-alpha.31) (2026-04-09)


### Bug Fixes

* wrap [@example](https://github.com/example) code in fenced blocks for TypeDoc markdown rendering ([b1aaa63](https://github.com/camunda/orchestration-cluster-api-js/commit/b1aaa6318ef86d134bdef114af5504a0519937c0))

# [8.9.0-alpha.30](https://github.com/camunda/orchestration-cluster-api-js/compare/v8.9.0-alpha.29...v8.9.0-alpha.30) (2026-04-09)


### Bug Fixes

* make strip regex CRLF-safe for idempotent injection ([4bab8a4](https://github.com/camunda/orchestration-cluster-api-js/commit/4bab8a4d6fd5eaf19567a837c711fd8035604eb6))


### Features

* inline example code in JSDoc for IntelliSense ([26a51d0](https://github.com/camunda/orchestration-cluster-api-js/commit/26a51d0310b129b78b45e8636742dc32804967ad))

# [8.9.0-alpha.29](https://github.com/camunda/orchestration-cluster-api-js/compare/v8.9.0-alpha.28...v8.9.0-alpha.29) (2026-04-08)


### Bug Fixes

* validate SDK_MODE against supported modes in benchmark scripts ([5aa1785](https://github.com/camunda/orchestration-cluster-api-js/commit/5aa1785eda4aa456a7350e33376a1122fec2269d))

# [8.9.0-alpha.28](https://github.com/camunda/orchestration-cluster-api-js/compare/v8.9.0-alpha.27...v8.9.0-alpha.28) (2026-04-08)


### Bug Fixes

* shorten discriminant labels for multi-entry operations ([701aed6](https://github.com/camunda/orchestration-cluster-api-js/commit/701aed6a471ef2b138380e34f14c1d0f4d3469c5))


### Features

* add imports field to operation-map entries ([a7ecf5f](https://github.com/camunda/orchestration-cluster-api-js/commit/a7ecf5fc68277565afecb2518de583e9f345de9b))

# [8.9.0-alpha.27](https://github.com/camunda/orchestration-cluster-api-js/compare/v8.9.0-alpha.26...v8.9.0-alpha.27) (2026-04-02)


### Bug Fixes

* address review comments on mTLS tests and docs ([c7c26df](https://github.com/camunda/orchestration-cluster-api-js/commit/c7c26df1e3ab4bff848a5c4de7eacfc8e62f310a))


### Features

* support CA-only TLS (self-signed server certs) ([25f11a7](https://github.com/camunda/orchestration-cluster-api-js/commit/25f11a75a74e4cd32f5ada5ff8d41fc50398b902)), closes [#108](https://github.com/camunda/orchestration-cluster-api-js/issues/108)

# [8.9.0-alpha.26](https://github.com/camunda/orchestration-cluster-api-js/compare/v8.9.0-alpha.25...v8.9.0-alpha.26) (2026-04-02)


### Bug Fixes

* address PR review comments ([eac304d](https://github.com/camunda/orchestration-cluster-api-js/commit/eac304d5aceec4d1b6d4e9c07cd68169019db928))
* correct type errors in SDK examples ([4c95f12](https://github.com/camunda/orchestration-cluster-api-js/commit/4c95f12cf06e69d7b48b3e563cbddd6ebcefcfb7))
* remove redundant dynamic UserTaskKey imports ([078f083](https://github.com/camunda/orchestration-cluster-api-js/commit/078f08332fc6b6b5600d25241b4fa94869d3278a))

# [8.9.0-alpha.25](https://github.com/camunda/orchestration-cluster-api-js/compare/v8.9.0-alpha.24...v8.9.0-alpha.25) (2026-04-01)


### Bug Fixes

* remove duplicate import ([48f6d95](https://github.com/camunda/orchestration-cluster-api-js/commit/48f6d95f37b023c2d1b39f182ea8cc4c062bb88f))


### Features

* embed specHash from spec-metadata.json in published package ([1377f44](https://github.com/camunda/orchestration-cluster-api-js/commit/1377f44e505f524a2d43844227a71b904f1a4e90)), closes [#90](https://github.com/camunda/orchestration-cluster-api-js/issues/90)
* embed specHash from spec-metadata.json in published package ([3e0b4f8](https://github.com/camunda/orchestration-cluster-api-js/commit/3e0b4f805551a0d516b2feb358b065eca45081b8)), closes [#90](https://github.com/camunda/orchestration-cluster-api-js/issues/90)

# [8.9.0-alpha.24](https://github.com/camunda/orchestration-cluster-api-js/compare/v8.9.0-alpha.23...v8.9.0-alpha.24) (2026-03-30)


### Bug Fixes

* harden README code injection ([4745468](https://github.com/camunda/orchestration-cluster-api-js/commit/47454684f052027e1449367204e7097b2b26f271)), closes [#87](https://github.com/camunda/orchestration-cluster-api-js/issues/87)

# [8.9.0-alpha.23](https://github.com/camunda/orchestration-cluster-api-js/compare/v8.9.0-alpha.22...v8.9.0-alpha.23) (2026-03-30)


### Bug Fixes

* address PR review comments ([fd357d5](https://github.com/camunda/orchestration-cluster-api-js/commit/fd357d5938dbb0e22d18711087b26560a802494c))
* address PR review comments on heritable worker defaults ([efec39c](https://github.com/camunda/orchestration-cluster-api-js/commit/efec39c54c788f625f27f7be70c830321ff43ef6))
* **config:** add signedInt schema type for CAMUNDA_WORKER_REQUEST_TIMEOUT ([9f9f794](https://github.com/camunda/orchestration-cluster-api-js/commit/9f9f7949e3b1cfcf90ab8abf723595276c41a18d))
* **tests:** convert threaded handler fixtures to .js for Node 20 compat ([1e5f7b1](https://github.com/camunda/orchestration-cluster-api-js/commit/1e5f7b17931043adade84c7630264a1ed543cf2a))
* **threadedJobWorker:** extract validated fields to fix TS strict null errors ([7097cbd](https://github.com/camunda/orchestration-cluster-api-js/commit/7097cbde12076b8ba0d35208cedf7ebe1c891493))
* **threadPool:** don't pass TS strip flags to workers on Node < 22 ([dbf18d3](https://github.com/camunda/orchestration-cluster-api-js/commit/dbf18d3ab92ed1fd5fdf54988c1f613eaf7b09e3))
* use number types for int config overrides in tests and examples ([f7bfa2f](https://github.com/camunda/orchestration-cluster-api-js/commit/f7bfa2f3d9be5152d4cf9a1ca6d0d4f8c117e14b))
* wire README worker-defaults examples into snippet injection ([7759561](https://github.com/camunda/orchestration-cluster-api-js/commit/775956168f588dd02bf6e969ed641f3abb67e288))


### Features

* heritable worker defaults via CAMUNDA_WORKER_* env vars ([0311308](https://github.com/camunda/orchestration-cluster-api-js/commit/03113084fb15566bdf7d3bbb3d0d6e78ef582584))

# [8.9.0-alpha.22](https://github.com/camunda/orchestration-cluster-api-js/compare/v8.9.0-alpha.21...v8.9.0-alpha.22) (2026-03-30)


### Bug Fixes

* address PR review comments ([ae51b85](https://github.com/camunda/orchestration-cluster-api-js/commit/ae51b8534239de5bb0ca61c1897dfe89514a740d))
* address PR review comments on job corrections ([3a82c3a](https://github.com/camunda/orchestration-cluster-api-js/commit/3a82c3a06e25f589ccc9638aba191affa8f25948))
* address review comments on PR [#85](https://github.com/camunda/orchestration-cluster-api-js/issues/85) ([3d3a810](https://github.com/camunda/orchestration-cluster-api-js/commit/3d3a8109742e6b3fec2e17aecc729565da871ed9))
* restore 'Later, on shutdown:' comment and fix test formatting ([aed9ba5](https://github.com/camunda/orchestration-cluster-api-js/commit/aed9ba5eb0ed5351da0c1c2a84cf3b40c88f63b5))


### Features

* support job corrections in worker job.complete() ([790e15d](https://github.com/camunda/orchestration-cluster-api-js/commit/790e15d675ef3fea09c47cb820a1bc960a075ff6))

# [8.9.0-alpha.21](https://github.com/camunda/orchestration-cluster-api-js/compare/v8.9.0-alpha.20...v8.9.0-alpha.21) (2026-03-25)


### Bug Fixes

* add void suppressions and fix unused variables in examples ([36c8c6d](https://github.com/camunda/orchestration-cluster-api-js/commit/36c8c6d2e42a7c8c9ac6586d1ab0125d96bb5715))

# [8.9.0-alpha.20](https://github.com/camunda/orchestration-cluster-api-js/compare/v8.9.0-alpha.19...v8.9.0-alpha.20) (2026-03-24)

### Bug Fixes

- remove unused p-retry dependency ([4065fa2](https://github.com/camunda/orchestration-cluster-api-js/commit/4065fa2dcd7074c457c2b1cf2b349177e9b26780))

# [8.9.0-alpha.19](https://github.com/camunda/orchestration-cluster-api-js/compare/v8.9.0-alpha.18...v8.9.0-alpha.19) (2026-03-23)

### Bug Fixes

- address PR review comments ([028f361](https://github.com/camunda/orchestration-cluster-api-js/commit/028f361e31a6b84e0446eda095f67c0c9b9b68eb))
- address review feedback for Node 20 compat and type imports ([de1000c](https://github.com/camunda/orchestration-cluster-api-js/commit/de1000cde930a4bd0f55d5d538a1622a6800c824))
- correct type errors in readme examples ([ddea9ad](https://github.com/camunda/orchestration-cluster-api-js/commit/ddea9ad241cdce0bbe99917319dd2c9d9722645e))

### Features

- add compilable README examples with snippet sync ([a687a47](https://github.com/camunda/orchestration-cluster-api-js/commit/a687a47bf628c5da9f2a94677cdf79b5fcaf0671))

# [8.9.0-alpha.18](https://github.com/camunda/orchestration-cluster-api-js/compare/v8.9.0-alpha.17...v8.9.0-alpha.18) (2026-03-21)

### Bug Fixes

- prevent fetch wrapper accumulation and abort listener leak ([b5658d6](https://github.com/camunda/orchestration-cluster-api-js/commit/b5658d6ec8567d4dc5215400a3d154b9caa47f7f))

# [8.9.0-alpha.17](https://github.com/camunda/orchestration-cluster-api-js/compare/v8.9.0-alpha.16...v8.9.0-alpha.17) (2026-03-20)

### Features

- lazy-load zod validation schemas to reduce baseline memory footprint ([3d598ef](https://github.com/camunda/orchestration-cluster-api-js/commit/3d598effb41fa31a25eaf743160858f9eee18d83))

# [8.9.0-alpha.16](https://github.com/camunda/orchestration-cluster-api-js/compare/v8.9.0-alpha.15...v8.9.0-alpha.16) (2026-03-19)

### Bug Fixes

- threaded worker performance regression fix ([dad2fa8](https://github.com/camunda/orchestration-cluster-api-js/commit/dad2fa88f5598bc9530745e44628fefa417e6e23))
- use correct default port in docker-compose ([3cb1641](https://github.com/camunda/orchestration-cluster-api-js/commit/3cb16417f97bb3f64f646bc85857ae4ed38708c1))

# [8.9.0-alpha.15](https://github.com/camunda/orchestration-cluster-api-js/compare/v8.9.0-alpha.14...v8.9.0-alpha.15) (2026-03-19)

### Bug Fixes

- respawn worker threads after error/exit ([0155eff](https://github.com/camunda/orchestration-cluster-api-js/commit/0155eff714ba0fb6c7b81e3883977da87008972a))

# [8.9.0-alpha.14](https://github.com/camunda/orchestration-cluster-api-js/compare/v8.9.0-alpha.13...v8.9.0-alpha.14) (2026-03-18)

### Bug Fixes

- address PR review comments for threaded worker ([3eabf5d](https://github.com/camunda/orchestration-cluster-api-js/commit/3eabf5dfc2424a875a498978acec7a865a0d151b))
- emit threadWorkerEntry to dist and resolve path in ESM ([3f00041](https://github.com/camunda/orchestration-cluster-api-js/commit/3f0004199040fbc904426520efccdd9528b2afcd))
- fix constraint validation for unicode regex ([8347376](https://github.com/camunda/orchestration-cluster-api-js/commit/834737664db9a76177cd9f7c652141bc20a45ddb))

### Features

- add performance test, rebuild latest ([1984ad3](https://github.com/camunda/orchestration-cluster-api-js/commit/1984ad38a83f1c652e1f30b2e9751e9800b8cf2e))
- add threadedJobWorker ([1e6b049](https://github.com/camunda/orchestration-cluster-api-js/commit/1e6b049c09cd7078c70b020cc4f9370f527a444d))
- build from latest stable/8.9 ([2798004](https://github.com/camunda/orchestration-cluster-api-js/commit/279800491c202f46b0fea7efc8a7a3ced328a339))
- rebuild from latest stable/8.9 ([e2c8d04](https://github.com/camunda/orchestration-cluster-api-js/commit/e2c8d04280f4991eb5e2564688bc9dbce3c748a8))

# [8.9.0-alpha.13](https://github.com/camunda/orchestration-cluster-api-js/compare/v8.9.0-alpha.12...v8.9.0-alpha.13) (2026-03-09)

### Features

- add backoff-at-floor to backpressure algorithm ([a0504bc](https://github.com/camunda/orchestration-cluster-api-js/commit/a0504bcdfd3e24c47e168cddc59aeae957bfc8dd))

# [8.9.0-alpha.12](https://github.com/camunda/orchestration-cluster-api-js/compare/v8.9.0-alpha.11...v8.9.0-alpha.12) (2026-03-08)

### Features

- build from hardened contract in 8.9 ([03ef35a](https://github.com/camunda/orchestration-cluster-api-js/commit/03ef35a9cda1913bf11bd42b07ae95829d4118cc))

# [8.9.0-alpha.11](https://github.com/camunda/orchestration-cluster-api-js/compare/v8.9.0-alpha.10...v8.9.0-alpha.11) (2026-03-06)

### Features

- add per-operation retry config. New tuning for backpressure ([9dd921a](https://github.com/camunda/orchestration-cluster-api-js/commit/9dd921a0eae67d56d0e8a7d6423ac7d8a3edd3b4))

# [8.9.0-alpha.10](https://github.com/camunda/orchestration-cluster-api-js/compare/v8.9.0-alpha.9...v8.9.0-alpha.10) (2026-03-05)

### Features

- tune backpressure ([b64c6f1](https://github.com/camunda/orchestration-cluster-api-js/commit/b64c6f14a5b4755881cb1c79c804a5cd8403145f))

# [8.9.0-alpha.9](https://github.com/camunda/orchestration-cluster-api-js/compare/v8.9.0-alpha.8...v8.9.0-alpha.9) (2026-03-05)

### Features

- add startup jitter for workers ([95b431d](https://github.com/camunda/orchestration-cluster-api-js/commit/95b431d97fc42aaddfde0b744a8ad94bf82ce401))
- regenerate from stable/8.9 ([390a04e](https://github.com/camunda/orchestration-cluster-api-js/commit/390a04e6ea06b462ffd6d77d4ed10a3bf31dffda))

# [8.9.0-alpha.8](https://github.com/camunda/orchestration-cluster-api-js/compare/v8.9.0-alpha.7...v8.9.0-alpha.8) (2026-03-02)

### Features

- support deprecated enums ([a1a2290](https://github.com/camunda/orchestration-cluster-api-js/commit/a1a22908fef6ca75ce353b851d4b6aabd7aa4522))

# [8.9.0-alpha.7](https://github.com/camunda/orchestration-cluster-api-js/compare/v8.9.0-alpha.6...v8.9.0-alpha.7) (2026-03-02)

### Bug Fixes

- rebuild from upstream spec ([efd13cb](https://github.com/camunda/orchestration-cluster-api-js/commit/efd13cbaec2e3fa2c0a8c0578f5d5b0fa0101715))

# [8.9.0-alpha.6](https://github.com/camunda/orchestration-cluster-api-js/compare/v8.9.0-alpha.5...v8.9.0-alpha.6) (2026-02-17)

### Features

- regenerate from latest schema ([c2d9dff](https://github.com/camunda/orchestration-cluster-api-js/commit/c2d9dffe96f645d2043f62335ef97bdc381b37b1))

## [1.2.4-alpha.1](https://github.com/camunda/orchestration-cluster-api-js/compare/v1.2.3...v1.2.4-alpha.1) (2026-01-22)

### Bug Fixes

- correctly type optional parameters ([8fef8c8](https://github.com/camunda/orchestration-cluster-api-js/commit/8fef8c8a4bc69a3dd86b76ac1e01431d97607050))
- enhance response validation error message ([d138134](https://github.com/camunda/orchestration-cluster-api-js/commit/d1381348f46c187e8321fdec088b7654b70c4fa8))
- handle multi-part spec ([86ac930](https://github.com/camunda/orchestration-cluster-api-js/commit/86ac930e3b599126cf5446bcaa323089049bb4ef))
- **spec:** prevent path-local $like refs breaking dts build ([3b75200](https://github.com/camunda/orchestration-cluster-api-js/commit/3b75200caeffb198f072668567cff7e34f5700f0))

### Features

- build 8.9 from monorepo spec ([a80303d](https://github.com/camunda/orchestration-cluster-api-js/commit/a80303d3a54f2d6db77c428f46848f131bd8bf42))
- build from 8.9 spec ([e4ab53c](https://github.com/camunda/orchestration-cluster-api-js/commit/e4ab53cd253ca5d1fcf2d0bf0626c8d26c7da49c))

## [1.2.3](https://github.com/camunda/orchestration-cluster-api-js/compare/v1.2.2...v1.2.3) (2025-12-05)

### Bug Fixes

- support fetchVariables in job worker ([b672d8d](https://github.com/camunda/orchestration-cluster-api-js/commit/b672d8d3ec499624a58d1db2b8e920f3ccc77ebc))

## [1.2.2](https://github.com/camunda/orchestration-cluster-api-js/compare/v1.2.1...v1.2.2) (2025-12-01)

### Bug Fixes

- set default requestTimeout to 0 ([c18a22a](https://github.com/camunda/orchestration-cluster-api-js/commit/c18a22a0f5dacfcd6b16ac16d8260307a17f87d9))

## [1.2.1](https://github.com/camunda/orchestration-cluster-api-js/compare/v1.2.0...v1.2.1) (2025-11-28)

### Bug Fixes

- add job.error method ([285e743](https://github.com/camunda/orchestration-cluster-api-js/commit/285e743a0d6f0020ba5b25bf7f048748edcd63b4))

# [1.2.0](https://github.com/camunda/orchestration-cluster-api-js/compare/v1.1.5...v1.2.0) (2025-11-13)

### Features

- add silly level logging ([a8a4aad](https://github.com/camunda/orchestration-cluster-api-js/commit/a8a4aadd3556d5c441d63d2a9b3943a68dc747e5))

## [1.1.5](https://github.com/camunda/orchestration-cluster-api-js/compare/v1.1.4...v1.1.5) (2025-11-13)

### Bug Fixes

- use creds from SaaS correctly. fixes [#28](https://github.com/camunda/orchestration-cluster-api-js/issues/28) ([348bc9e](https://github.com/camunda/orchestration-cluster-api-js/commit/348bc9e3916b7a549ddd17215cd4367877805216))

## [1.1.4](https://github.com/camunda/orchestration-cluster-api-js/compare/v1.1.3...v1.1.4) (2025-11-13)

### Bug Fixes

- **ci:** prevent BUILDINFO drift from parallel matrix jobs ([45edce6](https://github.com/camunda/orchestration-cluster-api-js/commit/45edce610714cf8cb51ca31833f5469bc925085b))
- **gen:** regenerate artifacts ([da77e80](https://github.com/camunda/orchestration-cluster-api-js/commit/da77e809ca58c41f5486c392e46d6ad43954a369))
- mark methods experimental ([f88a8cd](https://github.com/camunda/orchestration-cluster-api-js/commit/f88a8cd6689774ff5cb08c279b04f788d2298375))
- remove pre-release note ([0c3c26d](https://github.com/camunda/orchestration-cluster-api-js/commit/0c3c26d4b674a33aa5f1a3e9c68f131f90411729))
- update dependencies ([faacf92](https://github.com/camunda/orchestration-cluster-api-js/commit/faacf92d995add72bcbc41e9740b9bf746b714e3))

## [1.1.3](https://github.com/camunda/orchestration-cluster-api-js/compare/v1.1.2...v1.1.3) (2025-11-10)

### Bug Fixes

- log backpressure at debug ([ef8fd69](https://github.com/camunda/orchestration-cluster-api-js/commit/ef8fd6999a39b8ed25a57a3647ec3b20928da640))

## [1.1.2](https://github.com/camunda/orchestration-cluster-api-js/compare/v1.1.1...v1.1.2) (2025-11-10)

### Bug Fixes

- fix typings upstream ([3b933df](https://github.com/camunda/orchestration-cluster-api-js/commit/3b933df98480e061baa67e2884fbbbea4e2cd797))
- specify poll timeout in worker ([7c8f217](https://github.com/camunda/orchestration-cluster-api-js/commit/7c8f217a5fa9b83dd40bc968121373a6bd78aea0))
- update some typings ([0085ac2](https://github.com/camunda/orchestration-cluster-api-js/commit/0085ac22ebadbd9fb581170162b164a00e3f5f57))

## [1.1.1](https://github.com/camunda/orchestration-cluster-api-js/compare/v1.1.0...v1.1.1) (2025-11-07)

### Bug Fixes

- preserve cancelable promise in loose client ([c1d49ba](https://github.com/camunda/orchestration-cluster-api-js/commit/c1d49ba3f38be97fa8e2d212b6ccbc3158256a5d))

# [1.1.0](https://github.com/camunda/orchestration-cluster-api-js/compare/v1.0.0...v1.1.0) (2025-11-05)

### Features

- add CamundaSupportLogger ([2562abc](https://github.com/camunda/orchestration-cluster-api-js/commit/2562abc2849161d5a306fda19776eb30c2ab56b4))
- enrich activated jobs with resolution methods ([2bbd361](https://github.com/camunda/orchestration-cluster-api-js/commit/2bbd36142abc21b34f9b9aaa16639efa6859835c))
- log telemetry at trace level ([822bf29](https://github.com/camunda/orchestration-cluster-api-js/commit/822bf29f9ef6add9f6d5668e024f8376bf2483e8))
- propagate cancel throw to caller ([c69fc0c](https://github.com/camunda/orchestration-cluster-api-js/commit/c69fc0c52881498c32b80da310a922892d92b06f))
- use injected support logger ([b46606b](https://github.com/camunda/orchestration-cluster-api-js/commit/b46606bfd49e2dcf57e5e852a15142115188a4de))

# 1.0.0 (2025-10-23)

### Bug Fixes

- add v2 to configured REST address ([21899b2](https://github.com/camunda/orchestration-cluster-api-js/commit/21899b29b1487d43156e6f552230e3319d26e545))
- add v2 to default base url ([5812e21](https://github.com/camunda/orchestration-cluster-api-js/commit/5812e212fe8276f0accb78b060d281439717d3aa))
- enrich createResource after validation ([8a31753](https://github.com/camunda/orchestration-cluster-api-js/commit/8a317538176a0d83d16d4f4c1badf8d150ec0292))

### Features

- add camundacon demos ([f7b8d9c](https://github.com/camunda/orchestration-cluster-api-js/commit/f7b8d9c99ab1dcf4c699ae9343ea95b3df843469))
- add default TenantId config ([e881fe2](https://github.com/camunda/orchestration-cluster-api-js/commit/e881fe2d1d7f7aebdb400abdd3148fae57b03b51))
- add default tenantId to json bodies ([96a1730](https://github.com/camunda/orchestration-cluster-api-js/commit/96a1730bb8da8479f3236fb2aaeda5a4750cceaf))
- add global adaptive backpressure ([2fbb5c8](https://github.com/camunda/orchestration-cluster-api-js/commit/2fbb5c85396b04d0b54ae1aa7b91780bbc0bec01))
- add retry, fix tests ([94aac1c](https://github.com/camunda/orchestration-cluster-api-js/commit/94aac1c630cc6cf61a5ab7498f0e1f0d7ad5bc1d))
- allow backpressure profile via ctor ([64f88b0](https://github.com/camunda/orchestration-cluster-api-js/commit/64f88b0f34a28fced50482b3564a2429fb13e452))
- backoff on 500 and 503 ([9909ebc](https://github.com/camunda/orchestration-cluster-api-js/commit/9909ebcb22ffe37f2f14954225c727a010995423))
- backpressure legacy mode ([4c92277](https://github.com/camunda/orchestration-cluster-api-js/commit/4c92277c99362bbf80013494e7ac481ee23f42e2))
- camundacon demos ([8e0f7ad](https://github.com/camunda/orchestration-cluster-api-js/commit/8e0f7ad986bb52f5fcaccad648e43fbc4b983930))
- cross-platform Camunda 8 OC API client ([2e47bd7](https://github.com/camunda/orchestration-cluster-api-js/commit/2e47bd765f57e4b37fa64446132eeb8c9d4bab02))
- enable backpressure tuning ([923efe3](https://github.com/camunda/orchestration-cluster-api-js/commit/923efe3df5b22533f9ff5e5839d0fda0228643a9))
- implement job worker ([4fc3501](https://github.com/camunda/orchestration-cluster-api-js/commit/4fc3501a45ea5de4cc206897cbddaf704d6f76e7))
- use es for camundacon ([d598a1e](https://github.com/camunda/orchestration-cluster-api-js/commit/d598a1e5e91573976bb2d9e2ce6e3c2ea4e7ba03))
