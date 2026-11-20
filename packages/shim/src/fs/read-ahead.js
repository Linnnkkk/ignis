// Fetches uncached notes in one batch alongside a content-cache miss.

import { currentVaultId, readCoordinator } from "./read-coordinator.js";
import { normalize } from "../util/path.js";
import {
  MAX_FILE_BYTES,
  fetchBatch,
  isPluginAsset,
  isTextPath,
} from "./indexer-prefetch.js";

const READ_AHEAD_FILES = 4;

function parentDir(path) {
  const slash = path.lastIndexOf("/");

  return slash < 0 ? "" : path.slice(0, slash);
}

export function createReadAhead(metadataCache, contentCache) {
  let inFlightBytes = 0;
  let roomNeededForLastSkippedBatch = 0;

  function freeCacheRoom() {
    return contentCache.maxSize - contentCache.currentBytes - inFlightBytes;
  }

  function isCandidate(path, missedPath, coordinator) {
    if (
      path === missedPath ||
      coordinator.pending(path) ||
      contentCache.has(path) ||
      !isTextPath(path) ||
      isPluginAsset(path)
    ) {
      return false;
    }

    const meta = metadataCache.get(path);

    return (
      !!meta &&
      meta.type === "file" &&
      meta.size > 0 &&
      meta.size <= MAX_FILE_BYTES
    );
  }

  function candidatesAround(missedPath) {
    const folder = parentDir(missedPath);
    const selected = [];
    const coordinator = readCoordinator(contentCache);
    for (const path of metadataCache.iterateFolder(folder)) {
      if (isCandidate(path, missedPath, coordinator)) selected.push(path);
      if (selected.length === READ_AHEAD_FILES) return selected;
    }
    // Preserve same-folder-first and original global insertion order for fallback.
    for (const path of metadataCache.iterateKeys()) {
      if (parentDir(path) !== folder && isCandidate(path, missedPath, coordinator)) {
        selected.push(path);
        if (selected.length === READ_AHEAD_FILES) break;
      }
    }
    return selected;
  }

  function inFlightBatchFor(path) {
    return readCoordinator(contentCache).pending(normalize(path));
  }

  function fetchAround(path) {
    // Startup indexing can call readFile for many notes. On WebDAV, avoid
    // turning each of those demanded reads into four speculative DAV reads.
    const startup = globalThis.window?.__ignisBooting !== false;
    if (startup && globalThis.window?.__vaultConfig?.remote === true) {
      return;
    }

    if (freeCacheRoom() < roomNeededForLastSkippedBatch) {
      return;
    }

    const missedPath = normalize(path);
    const paths = candidatesAround(missedPath);

    if (paths.length === 0) {
      return;
    }

    const bytes = paths.reduce((sum, p) => sum + metadataCache.get(p).size, 0);

    // Don't start a batch that would evict notes.
    if (bytes > freeCacheRoom()) {
      roomNeededForLastSkippedBatch = bytes;
      return;
    }

    roomNeededForLastSkippedBatch = 0;
    inFlightBytes += bytes;

    const vaultId = currentVaultId();
    const coordinator = readCoordinator(contentCache, vaultId);
    for (const p of paths) {
      const entry = coordinator.claim(p);
      const size = metadataCache.get(p).size;
      if (!entry.owner) { inFlightBytes -= size; continue; }
      // Individual responses prevent a slow neighbour from delaying a demanded note.
      coordinator.background(1, () => fetchBatch(vaultId, [p], { background: true }))
        .then((result) => {
          const content = result.files?.[p];
          if (typeof content !== "string") throw new Error("batch-read missing file: " + p);
          entry.resolve(content);
        })
        .catch(entry.reject)
        .finally(() => { inFlightBytes -= size; });
    }

  }

  return { inFlightBatchFor, fetchAround };
}
