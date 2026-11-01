# WebDAV 1.4.5 synthetic performance comparison

Measured 2026-11-01 22:27:44 Asia/Shanghai; Node v22.20.0. This is an actual loopback HTTP DAV experiment using production backend/client modules. It does **not** measure Obsidian startup, bootstrap, layoutReady, first rendered note, a real vault, TLS, or Internet performance.

## Reproduce

```bash
node tools/webdav-performance-145.cjs
# Optional synthetic fixture parameters:
node tools/webdav-performance-145.cjs --delay=40 --slow=200 --dirs=12 --repeats=3
```

The script emits per-trial records on stderr and complete JSON, source SHA-256 hashes, and summaries on stdout. It uses only Node builtins; no install is required. It creates a loopback server on an ephemeral port and imports only backend/client modules and the new background scheduler. It reads no settings, registry, real vault, or credentials; the endpoint asserts Authorization is absent. Temporary HEAD modules are retained under the system temporary directory because this task prohibits deletion. It closes its own server and HTTP agents on completion.

Baseline is git HEAD `56af8df642fb772223506e12e4c74ebbd0d507bd`. `git show <commit>:apps/ignis-server/server/webdav/{client,backend}.js` materializes both files together in a fresh temporary directory; this preserves backend's relative `require('./client')`. Both files depend only on Node builtins. Current backend/client are required directly from the working tree, without rewriting production source. Each side uses its actual client keep-alive agent and asserts `maxSockets === 6`.

Actual raw output from this run: `/tmp/ignis-dav-perf-145-result.json`. HEAD modules: `/tmp/ignis-dav-perf-145-7c8GA4`. These are temporary reproducibility aids, not committed deliverables.

## Experiment definitions

Common fixture: 40ms server response delay; one background file (`bg-0.md`) takes 200ms; all GET bodies contain the same tiny synthetic text. Tree fixture has root + 12 direct child directories, each containing one synthetic note. Every Infinity PROPFIND returns HTTP 403 after the configured delay. Depth 1 returns valid DAV multistatus XML.

1. **Same-path 32:** issue 32 simultaneous calls to actual `backend.readFile('same.md', 'utf8')` on one backend. All returned content is checked. This directly compares HEAD's separate GETs against current path single-flight sharing.
2. **Background 50 + demanded distinct file:** submit all 50 distinct background paths before submitting `demanded.md`; wait until the initial 6 baseline / 4 current HTTP requests have actually reached the server. Baseline uses actual HEAD backend direct calls; current uses actual `runBackgroundRead(backend, read)` with cap 4 around actual current backend calls. Distinct paths remove dedup as an explanation. This compares equivalent background submission schedules, **not full historical route/shim orchestration**. Background queue is scoped to one backend. Demand latency starts when the foreground call is made and ends when its body is returned; demand queue latency ends at server receipt, including local client/socket scheduling. It is a demanded backend read, not rendered note latency. End-to-end batch time includes all 51 operations.
3. **Simultaneous tree 8:** eight simultaneous `backend.listTree()` calls on one backend. Actual current backend supplies `session: this`; actual HEAD backend does not share scans. Assert each result has all 24 expected paths. One fresh backend/endpoint is used per trial.
4. **Sequential tree 3:** three awaited `backend.listTree()` calls on one backend, fresh per trial. This checks session memory of explicit Infinity rejection while still doing fresh Depth 1 scans. Expected: HEAD 3 Infinity + 39 Depth 1; current 1 Infinity + 39 Depth 1. There is no completed-tree snapshot cache in this experiment.

There are three trials per case, alternating version order. Counts are asserted on every trial; server-observed concurrency must never exceed 6. The server measures simultaneous active requests, not promises submitted. Three-trial p95 uses nearest rank and is the maximum of those three samples; it is a descriptive small-sample value, not a stable tail estimate. Per-caller and per-request service p50/p95 are also retained in raw JSON. Caller latency includes waiting from submission; server service latency starts at HTTP receipt.

## Results

All request counts were identical across the three trials. Times are milliseconds. Batch p50/p95 are across trials; throughput is the median completed logical operations per second (32 reads, 51 reads, 8 scans, or 3 scans respectively).

| Experiment | Version | HTTP requests | Max actual concurrency | Batch p50 / p95 | Logical ops/s |
| --- | --- | ---: | ---: | ---: | ---: |
| Same-path 32 | HEAD | 32 GET | 6 | 263.13 / 280.20 | 121.61 |
| Same-path 32 | Current | 1 GET | 1 | 43.03 / 44.17 | 743.62 |
| Background 50 + demand | HEAD direct | 51 GET | 6 | 410.43 / 422.78 | 124.26 |
| Background 50 + demand | Current cap 4 | 51 GET | 5 | 597.13 / 605.63 | 85.41 |
| Simultaneous tree 8 | HEAD | 112 PROPFIND: 8 Infinity + 104 Depth 1 | 6 | 839.22 / 840.72 | 9.53 |
| Simultaneous tree 8 | Current | 14 PROPFIND: 1 Infinity + 13 Depth 1 | 6 | 174.77 / 178.64 | 45.77 |
| Sequential tree 3 | HEAD | 42 PROPFIND: 3 Infinity + 39 Depth 1 | 6 | 521.90 / 531.73 | 5.75 |
| Sequential tree 3 | Current | 40 PROPFIND: 1 Infinity + 39 Depth 1 | 6 | 438.86 / 457.81 | 6.84 |

| Foreground distinct demanded file | HEAD direct p50 / p95 | Current cap 4 p50 / p95 |
| --- | ---: | ---: |
| Request-to-body latency | 408.42 / 418.08 | 43.23 / 43.35 |
| Request-to-server-receipt queue latency | 365.58 / 377.30 | 0.34 / 0.82 |

Same-path sharing removes 31/32 upstream requests (96.875%), with about 6.1× lower batch elapsed time here. The baseline is socket-limited: 32 logical calls still produce only six actual simultaneous requests.

The background cap substantially improves demand responsiveness here (about 9.4× lower median request-to-body latency), with a measurable bulk tradeoff: all-work completion takes about 45.5% longer and median aggregate throughput falls about 31.3%. The 50 logical background submissions enter a four-active scheduler in current; one additional demanded read yields maximum observed concurrency 5. Baseline submits all 50 directly into the six-socket agent, leaving the demanded read waiting behind already submitted work. Reserving slots is the measured benefit; background-only throughput is not improved. The fixture's one 200ms slow background file does not block a reserved foreground slot.

Concurrent tree sharing removes seven repeated traversals: 112 → 14 requests (87.5% fewer), with about 4.8× lower batch elapsed time. Sequential calls still perform all 39 Depth 1 requests, demonstrating that completed data is not reused; only the two repeated failing Infinity probes are saved. The observed sequential timing also includes scheduler/runtime jitter and should not be interpreted as an exact 80ms guarantee.

## Individual trial evidence

| Case / version | Batch times, trials 1 / 2 / 3 | Caller p50, trials 1 / 2 / 3 | Caller p95, trials 1 / 2 / 3 |
| --- | --- | --- | --- |
| Same-path / HEAD | 263.13 / 280.20 / 258.18 | 133.33 / 139.30 / 128.70 | 258.19 / 278.14 / 256.19 |
| Same-path / current | 44.17 / 43.03 / 42.07 | 43.19 / 42.64 / 41.82 | 43.24 / 42.68 / 41.84 |
| Background / HEAD | 422.78 / 407.40 / 410.43 | 218.40 / 207.62 / 213.66 | 388.76 / 378.52 / 384.53 |
| Background / current | 597.13 / 596.05 / 605.63 | 336.15 / 341.84 / 328.80 | 555.53 / 555.30 / 561.38 |
| Tree simultaneous / HEAD | 840.72 / 839.22 / 798.80 | 670.38 / 670.45 / 630.92 | 837.73 / 838.31 / 798.29 |
| Tree simultaneous / current | 178.64 / 168.68 / 174.77 | 177.06 / 167.66 / 174.56 | 178.59 / 168.66 / 174.75 |
| Tree sequential / HEAD | 531.73 / 521.90 / 520.53 | 174.99 / 171.88 / 174.13 | 183.55 / 179.81 / 175.58 |
| Tree sequential / current | 428.20 / 438.86 / 457.81 | 130.56 / 132.60 / 133.14 | 171.05 / 174.20 / 196.17 |

Background caller quantiles above cover the 50 background tasks; demanded-file timing is reported separately. Server service p50 across individual trials ranged from 40.49 to 43.12ms; service p95 ranged from 40.49 to 50.35ms. The single deliberately slow file is fewer than 5% of the 51 reads, so service p95 does not capture its 200ms delay; total elapsed and queue measurements include it.

## Existing regression verification

No mutation/staleness tests were duplicated in the benchmark. Ran the existing three suites:

```bash
NODE_PATH=/tmp/ignis-build-deps-20261028/node_modules node node_modules/vitest/vitest.mjs run \
  apps/ignis-server/server/webdav/backend.test.mjs \
  apps/ignis-server/server/webdav/client.test.mjs \
  apps/ignis-server/server/webdav/background-reads.test.mjs
```

**76/76 passed**, 3/3 files; Vitest 3.2.6, 1.89s. Backend suite 38; client suite 36; background scheduler suite 2.

The first test launch without `NODE_PATH` failed before tests because `@rollup/rollup-linux-arm64-gnu` was absent from repository dependencies. Reused the already existing ARM64 dependency directory above; nothing was installed or changed to resolve this.

Existing backend tests cover sharing across normalized paths/encodings, independent mutable buffers, no completed body cache, HTTP/transport failure cleanup and retry, write/conditionalWrite/rename/copy/mkdir/unlink/rmdir/rm/utimes detaching relevant in-flight reads, old GET completion not removing a replacement GET, root descendant detachment, append read/modify/write boundaries, and failed mutation detachment. Existing client tests cover session isolation, scan option separation, failed scan retries, fresh sequential scans, and session-specific explicit Infinity rejection including 403/409/422. These passing tests provide regression evidence for their assertions; the performance experiment itself only issues GET/PROPFIND and does not independently prove every application race safe.

## Source identity and scope

| Module | HEAD SHA-256 | Current SHA-256 |
| --- | --- | --- |
| client.js | `4aa55d486c30d5e1324fa68710a7c6be7dcaa6156d7e903c1dfc4c5d5160416f` | `17a0c7df0fe4b40832187c09fbf548bc12ee1c3f76265317bb5f03979dad59a8` |
| backend.js | `0d89ca757d5854f5ec578c588947225e92f5a795129a90e6081abec5f36a75f0` | `fd5a5adf3314fe92343d682a13cce15ae5fd568e6b242bba27750da40a446737` |

Only `tools/webdav-performance-145.cjs` and this local report were authored by this task. Production files and existing tests belong to the parent task. No install, commit, push, or delete was performed. Benchmark execution: one full run, zero benchmark fix/rerun rounds; existing test runner retried once with an existing dependency path. The script captures HEAD and working-tree hashes anew each invocation, so later source changes can be distinguished from these measurements.
