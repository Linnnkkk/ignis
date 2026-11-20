// Pre-fetches vault file contents into the content cache before Obsidian boots, so its startup reads hit the cache instead of the network.
// The priority slice is awaited and gates boot; the bulk slice streams afterward without blocking it.

import { isCacheablePath, readCachedAsset } from "./persistent-cache.js";
import { readCoordinator } from "./read-coordinator.js";

const TEXT_EXTENSIONS = new Set([
  ".md",
  ".markdown",
  ".txt",
  ".json",
  ".csv",
  ".css",
  ".js",
  ".ts",
  ".tsx",
  ".mjs",
  ".cjs",
  ".html",
  ".xml",
  ".yaml",
  ".yml",
  ".toml",
  ".svg",
]);

export const MAX_FILE_BYTES = 512 * 1024;

// Plugin bundles run a few MB and Obsidian needs them at boot, so priority accepts larger files than bulk.
// Raised from 4 MB to 16 MB: real vaults routinely ship 10 MB+ bundles (a 1064-file test vault was
// 85% plugin weight, with one main.js at 11.98 MB). Excluding those meant pulling 12 MB on every
// cold boot instead of once. The per-slice byte budget still caps total boot I/O.
const PRIORITY_MAX_FILE_BYTES = 16 * 1024 * 1024;
const BATCH_SIZE = 50;
const BATCH_CONCURRENCY = 6; // concurrent in-flight batch-reads, to pipeline requests and hide round-trip latency
const RETRY_DELAYS_MS = [1000, 2000, 4000];

// Cap a slice's file count so a vault or plugin with tens of thousands of small files cannot turn boot into one request per file.
const MAX_FILES = 4000;
const PREFETCH_CACHE_FRACTION = 0.75; // leave cache headroom so on-demand reads do not immediately evict prefetched content
const PREFETCH_MAX_BYTES = 100 * 1024 * 1024; // ceiling on boot prefetch I/O regardless of cache size
const PREFETCH_MIN_BYTES = 8 * 1024 * 1024; // floor; a cache below 8 MB is clamped to its own size instead
const DEFAULT_CACHE_BYTES = 50 * 1024 * 1024;

export function isTextPath(path) {
  const dot = path.lastIndexOf(".");

  if (dot < 0) {
    return false;
  }

  return TEXT_EXTENSIONS.has(path.slice(dot).toLowerCase());
}

// Boot-critical files: root .obsidian configs and each plugin's entry files.
function isPriorityPath(path) {
  if (!path.startsWith(".obsidian/")) {
    return false;
  }

  if (/^\.obsidian\/[^/]+\.json$/.test(path)) {
    return true;
  }

  return /^\.obsidian\/plugins\/[^/]+\/(main\.js|manifest\.json|styles\.css)$/.test(
    path,
  );
}

function isDataJsonPath(path) {
  return /^\.obsidian\/plugins\/[^/]+\/data\.json$/.test(path);
}

// Plugin-internal files (icon packs, fonts) are read on demand, never at boot, and a plugin can bundle tens of thousands, so bulk skips them.
export function isPluginAsset(path) {
  return (
    /^\.obsidian\/plugins\/[^/]+\//.test(path) &&
    !isPriorityPath(path) &&
    !isDataJsonPath(path)
  );
}

// Scaled from the content cache and capped at the cache size itself, so the prefetch cannot evict its own content mid-fetch.
function prefetchByteBudget(contentCache) {
  const cacheMax =
    contentCache && Number.isFinite(contentCache.maxSize)
      ? contentCache.maxSize
      : DEFAULT_CACHE_BYTES;

  return Math.min(
    PREFETCH_MAX_BYTES,
    cacheMax,
    Math.max(
      PREFETCH_MIN_BYTES,
      Math.floor(cacheMax * PREFETCH_CACHE_FRACTION),
    ),
  );
}

function collectSlice(entries, predicate, perFileCap, budget, label) {
  const files = [];
  let bytes = 0;
  let truncated = 0;

  for (const [path, entry] of entries) {
    if (entry.type !== "file" || !isTextPath(path) || !predicate(path)) {
      continue;
    }

    const size = entry.size || 0;

    if (size === 0 || size > perFileCap) {
      continue;
    }

    if (bytes + size > budget) {
      continue;
    }

    if (files.length >= MAX_FILES) {
      truncated++;
      continue;
    }

    files.push({ path, size });
    bytes += size;
  }

  if (truncated > 0) {
    console.warn(
      `[ignis] Prefetch ${label} slice hit the ${MAX_FILES}-file cap; ${truncated} file(s) left for on-demand reads.`,
    );
  }

  return { files, bytes };
}

function selectPrefetchTargets(tree, totalBudget, remote) {
  // Tree key order matches directory traversal (the server walk emits parent before children).
  const entries = Object.entries(tree);

  // Priority draws from the whole budget first since its files are read during boot; warming them up front beats reading them on demand.
  // Admit the core boot files before each plugin's data.json so a large data.json cannot crowd out a core file.
  const core = collectSlice(
    entries,
    isPriorityPath,
    PRIORITY_MAX_FILE_BYTES,
    totalBudget,
    "priority",
  );

  const data = collectSlice(
    entries,
    isDataJsonPath,
    PRIORITY_MAX_FILE_BYTES,
    totalBudget - core.bytes,
    "data.json",
  );

  const priority = {
    files: [...core.files, ...data.files],
    bytes: core.bytes + data.bytes,
  };

  // A remote bulk batch still causes a DAV read for every file. Leave optional
  // content to demand reads instead of warming arbitrary traversal-order notes.
  if (remote) return { priority, bulk: null };

  const admitted = new Set(priority.files.map((f) => f.path));

  const bulk = collectSlice(
    entries,
    (path) => !admitted.has(path) && !isPluginAsset(path),
    MAX_FILE_BYTES,
    totalBudget - priority.bytes,
    "bulk",
  );

  return { priority, bulk };
}

export async function fetchBatch(vaultId, paths, options = {}) {
  const res = await fetch("/api/fs/batch-read", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ vault: vaultId, paths, ...(options.background ? { background: true } : {}) }),
  });

  if (!res.ok) {
    throw new Error("batch-read failed: " + res.status);
  }

  return res.json();
}

async function fetchBatchWithRetries(vaultId, paths, options) {
  for (const delay of RETRY_DELAYS_MS) {
    try {
      return await fetchBatch(vaultId, paths, options);
    } catch {
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }

  return fetchBatch(vaultId, paths, options);
}

async function runBatches(vaultId, slice, contentCache, label, onProgress) {
  if (slice.files.length === 0) {
    return;
  }

  const background = label === "bulk";
  const batchSize = background ? 4 : BATCH_SIZE;
  const concurrency = background ? 1 : BATCH_CONCURRENCY;
  const coordinator = readCoordinator(contentCache, vaultId);
  const t0 = Date.now();
  let cached = 0;
  let received = 0;

  // Report the total up front so the splash shows the target before the first batch lands.
  if (onProgress) {
    onProgress(0, slice.bytes);
  }

  const assets = slice.files.filter((f) => isCacheablePath(f.path));
  const batchFiles = slice.files.filter((f) => !isCacheablePath(f.path));
  let assetCursor = 0;

  async function assetWorker() {
    while (assetCursor < assets.length) {
      const file = assets[assetCursor++];
      const entry = coordinator.claim(file.path);
      try {
        if (entry.owner) {
          try {
            const load = () => readCachedAsset(vaultId, file.path);
            entry.resolve(await (background ? coordinator.background(1, load) : load()));
          } catch (error) { entry.reject(error); }
        }
        await entry.promise;
        cached++;
        received += file.size;
        if (onProgress) onProgress(received, slice.bytes);
      } catch {
        // No offline/stale fallback. Batch may still succeed if conditional reads are unavailable.
        batchFiles.push(file);
      }
    }
  }

  await Promise.all(Array.from(
    { length: Math.min(concurrency, assets.length) },
    () => assetWorker(),
  ));

  const batches = [];

  for (let i = 0; i < batchFiles.length; i += batchSize) {
    batches.push(batchFiles.slice(i, i + batchSize));
  }

  let cursor = 0;

  async function worker() {
    while (cursor < batches.length) {
      const batch = batches[cursor++];
      const entries = batch.map((file) => ({ file, entry: coordinator.claim(file.path) }));
      const owned = entries.filter(({ entry }) => entry.owner);
      if (owned.length) {
        try {
          const load = () => fetchBatchWithRetries(vaultId, owned.map(({ file }) => file.path), { background });
          const result = await (background ? coordinator.background(owned.length, load) : load());
          for (const { file, entry } of owned) {
            const content = result.files?.[file.path];
            if (typeof content === "string") entry.resolve(content);
            else entry.reject(new Error("batch-read missing file: " + file.path));
          }
        } catch (e) {
          for (const { entry } of owned) entry.reject(e);
          console.warn(`[ignis] Prefetch ${label} batch failed:`, e.message);
        }
      }
      const settled = await Promise.allSettled(entries.map(({ entry }) => entry.promise));
      cached += settled.filter((result) => result.status === "fulfilled").length;

      if (onProgress) {
        for (const f of batch) {
          received += f.size;
        }

        onProgress(received, slice.bytes);
      }
    }
  }

  const workerCount = Math.max(1, Math.min(concurrency, batches.length));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  const ms = Date.now() - t0;

  console.log(
    `[ignis] Prefetched ${label} ${cached}/${slice.files.length} files (${(slice.bytes / 1024).toFixed(0)} KB) in ${ms}ms`,
  );
}

export function prefetchVaultContent(
  vaultId,
  tree,
  contentCache,
  options = {},
) {
  if (!vaultId || !tree) {
    return { priority: Promise.resolve(), bulk: Promise.resolve() };
  }

  const totalBudget = prefetchByteBudget(contentCache);
  let slices;
  async function select() {
    let targets = tree;
    const listPath = ".obsidian/community-plugins.json";
    if (options.enabledPluginsOnly && tree[listPath]?.type === "file") {
      // Read the live enablement list and every manifest in one request, never
      // an old IDB copy or a tree timestamp. community-plugins.json lists plugin
      // ids, and a plugin's folder name need not equal its id (e.g. folder
      // "Components" with id "components"), so folders are mapped through
      // manifest.json. Unknown enablement must not exclude any plugin.
      try {
        const manifestPaths = Object.keys(tree).filter((path) =>
          tree[path]?.type === "file" && /^\.obsidian\/plugins\/[^/]+\/manifest\.json$/.test(path));
        const coordinator = readCoordinator(contentCache, vaultId);
        const entries = [listPath, ...manifestPaths].map((path) => ({ path, entry: coordinator.claim(path) }));
        const owned = entries.filter(({ entry }) => entry.owner);
        if (owned.length) {
          try {
            const result = await fetchBatch(vaultId, owned.map(({ path }) => path));
            for (const { path, entry } of owned) {
              const body = result.files?.[path];
              if (typeof body === "string") entry.resolve(body);
              else entry.reject(new Error("Missing " + path));
            }
          } catch (error) {
            for (const { entry } of owned) entry.reject(error);
          }
        }
        const [listEntry, ...manifestEntries] = entries;
        const ids = JSON.parse(await listEntry.entry.promise);
        if (listEntry.entry.version === contentCache.pathUpdates(listPath) && Array.isArray(ids) && ids.every(id => typeof id === "string" && id.length > 0 && !/[\\/\\\\]/.test(id))) {
          const enabledIds = new Set(ids);
          const enabledFolders = new Set();
          // Manifests read here are already in the content cache; do not fetch them again.
          const fetched = new Set();
          await Promise.all(manifestEntries.map(async ({ path, entry }) => {
            const folder = path.split("/")[2];
            try {
              const body = await entry.promise;
              fetched.add(path);
              const manifest = JSON.parse(body);
              // A manifest without a usable id keeps its folder warm.
              if (typeof manifest?.id !== "string" || !manifest.id || enabledIds.has(manifest.id)) enabledFolders.add(folder);
            } catch {
              enabledFolders.add(folder);
            }
          }));
          const hasManifest = new Set(manifestEntries.map(({ path }) => path.split("/")[2]));
          targets = Object.fromEntries(Object.entries(tree).filter(([path]) => {
            // Manifests stay warm: Obsidian enumerates installed plugins as well.
            const match = /^\.obsidian\/plugins\/([^/]+)\/(main\.js|styles\.css|data\.json)$/.exec(path);
            if (path === listPath || fetched.has(path)) return false;
            if (!match) return true;
            // Without a manifest Obsidian cannot load the folder; keep prior behaviour.
            return !hasManifest.has(match[1]) ? enabledIds.has(match[1]) : enabledFolders.has(match[1]);
          }));
        }
      } catch {
        // Unknown enablement must not exclude any plugin from warmup.
      }
    }
    return selectPrefetchTargets(targets, totalBudget, options.remote);
  }
  const selected = options.enabledPluginsOnly
    ? select()
    : Promise.resolve(selectPrefetchTargets(tree, totalBudget, options.remote));
  const priorityDone = selected.then(result => {
    slices = result;
    return runBatches(vaultId, slices.priority, contentCache, "priority", options.onProgress);
  });

  // Local bulk streams after priority so it does not contend for boot connections.
  const bulkDone = priorityDone
    .catch(() => {})
    .then(() => slices?.bulk && runBatches(vaultId, slices.bulk, contentCache, "bulk"))
    .catch((e) => {
      console.warn("[ignis] Prefetch bulk failed:", e && e.message);
    });

  return { priority: priorityDone, bulk: bulkDone };
}
