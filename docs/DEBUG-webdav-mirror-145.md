# WebDAV 1.4.5 local mirror (bundle v67)

Date: 2026-11-02. Scope: mounted WebDAV vaults only; local vaults unchanged.

## Problem, measured

Real vault (Synology Apache WebDAV, LAN, `Depth: infinity` → 403): 90 dirs, 987 files,
34.9 MB (md 2.1 MB, `.obsidian` 29 MB). Every file carries a strong `getetag`. No gzip.

- The embedded server restarts with the app; every cache was in memory, so each
  launch re-crawled 91 directories and re-read whatever Obsidian/prefetch asked for.
- `remote-watcher` re-crawled the whole tree every 5 s after a scan: 92 PROPFIND /
  0.6 MB per scan ≈ **418 MB per open idle hour**. This, not launch, is the bulk of traffic.
- v66 "enabled plugins only" matched folder names against plugin ids. This vault has
  `Components`→`components`, `obsidian-form-flow`→`form-flow`, `any-block`→`any-block-*`,
  so the largest enabled bundle (11.98 MB) was dropped from priority prefetch.

## Changes

- `webdav/mirror.js` (new): per vault `<dataRoot>/webdav-mirror/<sha256(id,url,user)>/`
  with `tree.json` (tree, dir mtimes, ETags) and `blobs/` keyed by hash(path+validator).
  Validator = strong ETag + size, else size + mtime. Body reused only if validator and
  length match current metadata. Bodies > 16 MB not stored; unreferenced bodies pruned
  after a changed crawl.
- `client.js`: PROPFIND also asks `getetag`; `listTree` returns `etags` separately
  (public tree shape unchanged).
- `backend.js`: complete unfiltered listings replace mirror metadata; `stat` answers
  from metadata; `readFile` serves matching bodies from disk; PUT records the server's
  new ETag (one Depth 0 PROPFIND) and stores the written body; delete/move/copy/mkdir/
  utimes/conditional write invalidate. When booted from a snapshot, mutations wait for
  the first live crawl (cap 30 s). A write to a file whose ETag changed since the
  snapshot is saved as `name (冲突副本 YYYY-MM-DD HHmmss).ext`; the server copy is kept.
- `cache/crawl.js`: bootstrap waits ≤ 1.5 s for the live crawl, else serves the snapshot;
  the live result is handed to one reconcile (no second crawl), whose `replaced`
  broadcast makes clients resync and emit created/modified/deleted to Obsidian.
- `remote-watcher.js`: 10 s base, doubles on unchanged scans to 5 min, resets on change
  or when a client becomes visible. Pauses while every reporting client is hidden
  (a visible LAN browser keeps it polling). Route `POST /api/vault/webdav/visibility`;
  shim reports `visibilitychange`/`pagehide`/`pageshow`.
- `indexer-prefetch.js`: list + all manifests in one batch; folders mapped via
  `manifest.id`; unreadable/id-less manifests keep the folder warm; fetched manifests
  are not re-read by the priority slice.

## Real-server measurement (read-only; `tools/webdav-mirror-bench-145.cjs`)

Workload per launch: tree + stat/read of root configs, enabled plugin boot files and all
notes (889 files). Only PROPFIND/GET issued (script refuses others).

| Launch | Requests | MB | Ready |
| --- | ---: | ---: | ---: |
| Old backend (no client IDB help: upper bound) | 1870 | 32.48 | 5755 ms |
| New, first launch | 981 | 31.81 | 1396 ms |
| New, later launches (only background reconcile) | 92 | 0.60 | 29 ms |

Old real launches were smaller than the upper bound because plugin bodies already had
an IDB + 304 path; the per-file stat PROPFIND and note reads still went to the server.
Run order (old first) includes TLS/infinity-probe warm-up in the old tree time.

Idle open hour (scan = 92 PROPFIND / 0.60 MB / 167 ms): old fixed 5 s ≈ 418 MB;
new visible with backoff ≈ 9.6 MB; new hidden 0.

## Verification

- ignis vitest 1199/1199 (111 files; 2 node:test files run separately 17/17).
  New: `backend.mirror.test.mjs` (restart reuse, ETag-change refetch incl. same size +
  same second, corrupted body, write record, delete/move invalidation, gated write,
  conflict copy, prune), `remote-watcher.backoff.test.mjs`, plugin id ≠ folder tests.
- Vitreus `tools/*.test.cjs` 343 passed (`VITREUS_IGNIS_SOURCE` set for ai-integration).
- Bundle: only `server/index.js` and `shim-loader.js` replaced (49 members); proxy patch
  re-applied, `--check` PASS. Request-body fix is now in source (`globals/fetch.js`) and
  present in the bundle; `patch-ignis-request.py` reports FAIL-CLOSED only because esbuild
  emits the fetch.js section marker twice and strips the marker comment.

## Not verified / limits

- No device attached: snapshot boot, ArkWeb `visibilitychange` on app background, and
  real launch timing are untested on hardware.
- Deletions/creations by another device appear only after the next scan (≤ 5 min while
  idle, immediate on foreground). Simultaneous editing on two devices is not supported;
  only edits queued before the first reconcile are conflict-checked.
- A failed first crawl makes queued writes wait up to 30 s, then proceed unchecked.
- Mirror is kept when WebDAV is disabled (so re-enabling is warm); not size-capped beyond
  16 MB per file.

## Follow-up: "Loading plugins..." on a slow link (v68–v73)

On-device diagnostics (temporary, removed in v73) showed the Obsidian splash phase is
community plugins enabled one by one, and all adapter operations share Obsidian's
serial `FileSystemAdapter.queue`. Off the LAN, each plugin settings save
(`write` → `utimes`) cost several remote round trips inside that queue:
recursive mkdir issued one MKCOL (405) per path segment, the first write PUT
synchronously plus an ETag PROPFIND, and utimes waited for the write to reach the
server before a PROPPATCH that Synology ignores. obsidian-tasks rewrites
`.obsidian/types.json` ~10 times per launch, so it alone showed ~4 s.

Fixes: mkdir answers EEXIST for directories in the mirror; writeFile answers after
the PUT and records the ETag in the background; utimes on a mounted vault answers
from local state and runs flush + PROPPATCH in order behind the path's writes; shim
`fs.promises.utimes` no longer awaits the server touch (validation and local
metadata stay synchronous).

Same phone, same vault, off the LAN: phase 11.6 s (v70) → 7.9 s (v71) → 3.4 s (v72);
obsidian-tasks 4.5 s → 0.07 s; queued slow tasks 7.4 s → 0.8 s. Remaining: plugin
compile ≈2.1 s (components 12 MB ≈1.4 s; eval'd code gets no code cache) and
lifeos-pro onload CPU ≈0.8 s. A code-cache approach was deferred by the user.
