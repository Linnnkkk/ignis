// Change detection for mounted WebDAV vaults.
//
// A local vault is watched with chokidar, which relies on inotify. WebDAV
// exposes no change feed at all, so the only option is polling: re-read the
// tree and diff it against the previous snapshot. Depth: infinity makes a poll
// one round-trip (measured: ~120ms for a 1064-entry vault), which is why this
// is affordable at a short interval.
//
// Polling only runs while something is actually listening, so an idle server
// makes no requests at all.

const { watcher } = require("@ignis/server-core");

// Remote vaults have no push channel, so this interval bounds how long an
// external edit takes to appear. A poll crawls every directory (one PROPFIND
// each), so a short interval multiplies requests against the DAV server and
// risks throttling; keep the upstream default and let VITREUS_WEBDAV_POLL_MS
// opt into something faster on a small vault.
// A ready server answer costs one request (Depth: infinity); a server that
// refuses it must crawl every directory instead, so the same 5s interval would
// mean hundreds of requests. The interval follows the measured listing cost.
const DEFAULT_INTERVAL_MS = 5000;
const CRAWL_INTERVAL_MS = 15000;
const CRAWL_COST_MS = 800;
const MIN_INTERVAL_MS = 3000;
// A mass change (branch switch, bulk import) would otherwise flood the socket.
const MAX_EVENTS_PER_POLL = 200;

const pollers = new Map(); // vaultId -> { timer, snapshot, backend, intervalMs }

// Paths this server confirmed deleted, but the remote listing may still report.
// A poll must not resurrect them; only a direct stat that finds the file may.
const TOMBSTONE_MS = 10 * 60 * 1000;
const tombstones = new Map(); // vaultId -> Map<path, expiresAt>

function markDeleted(vaultId, relPaths) {
  let marks = tombstones.get(vaultId);
  if (!marks) { marks = new Map(); tombstones.set(vaultId, marks); }
  const until = Date.now() + TOMBSTONE_MS;
  for (const rel of relPaths) marks.set(rel, until);
}

function isTombstoned(vaultId, rel) {
  const marks = tombstones.get(vaultId);
  if (!marks) return false;
  const until = marks.get(rel);
  if (until === undefined) return false;
  if (until <= Date.now()) { marks.delete(rel); return false; }
  return true;
}

function clearTombstone(vaultId, rel) {
  tombstones.get(vaultId)?.delete(rel);
}

function snapshotOf(tree) {
  const map = new Map();

  for (const [rel, meta] of Object.entries(tree)) {
    map.set(rel, {
      type: meta.type,
      size: meta.size || 0,
      mtime: meta.mtime || 0,
      ctime: meta.ctime || meta.mtime || 0,
    });
  }

  return map;
}

// Pure so it can be tested without a server. Returns watcher-shaped events.
function diff(previous, next) {
  const events = [];

  for (const [rel, meta] of next) {
    const before = previous.get(rel);

    // Always emit a complete stat block: the client only records a file when
    // the timestamps arrive nested here, and a directory needs a real mtime.
    const stat = {
      size: meta.size || 0,
      mtime: meta.mtime || 0,
      ctime: meta.ctime || meta.mtime || 0,
    };
    if (before === undefined) {
      events.push({ type: meta.type === 'directory' ? 'folder-created' : 'created', path: rel, stat });
      continue;
    }
    if (before.type !== meta.type) {
      events.push({ type: 'deleted', path: rel });
      events.push({ type: meta.type === 'directory' ? 'folder-created' : 'created', path: rel, stat });
      continue;
    }

    // Size and mtime are the same signals the ETag scheme uses; if either
    // moved, the file changed.
    if (before.size !== meta.size || before.mtime !== meta.mtime) {
      events.push({
        type: meta.type === 'directory' ? 'folder-created' : 'modified',
        path: rel,
        stat,
      });
    }
  }

  for (const rel of previous.keys()) {
    if (!next.has(rel)) {
      events.push({ type: "deleted", path: rel });
    }
  }

  return events;
}

async function pollOnce(vaultId, entry) {
  if (entry.stopped || !watcher.hasListeners(vaultId)) {
    return { skipped: true, events: 0 };
  }

  let listed;
  const startedAt = Date.now();

  try {
    listed = await entry.backend.listTree();
    entry.lastCostMs = Date.now() - startedAt;
    if (listed.stats?.truncated) throw new Error("WebDAV 目录扫描被截断");
  } catch (e) {
    // A transient network failure must not reset the baseline, or the next
    // successful poll would report the whole vault as newly created.
    console.warn("[webdav] Poll failed for", vaultId + ":", e.message);
    return { error: e.message, events: 0 };
  }

  if (entry.stopped || !watcher.hasListeners(vaultId)) {
    return { skipped: true, events: 0 };
  }

  const next = snapshotOf(listed.tree);
  if (entry.snapshot === null) {
    entry.snapshot = next;
    return { events: 0, seeded: true };
  }
  let changes = diff(entry.snapshot, next);

  // A confirmed delete outranks the listing. Some servers (Alist) keep
  // answering both the directory listing AND a direct stat for a file they have
  // already deleted, so there is no probe to trust: within the tombstone window
  // the path simply stays deleted.
  if (tombstones.has(vaultId)) {
    changes = changes.filter((event) => {
      if (!isTombstoned(vaultId, event.path)) {
        return true;
      }
      // Keep the baseline honest so the path is not re-diffed every poll.
      next.delete(event.path);
      return false;
    });
  }

  let emitted = 0;

  // Advance only the paths actually delivered; remaining changes stay in the
  // diff and are processed by the next poll instead of disappearing.
  for (const event of changes.slice(0, MAX_EVENTS_PER_POLL)) {
    if (entry.stopped || !watcher.hasListeners(vaultId) || !watcher.emitEvent(vaultId, event)) break;
    if (event.type === "deleted") entry.snapshot.delete(event.path);
    else entry.snapshot.set(event.path, next.get(event.path));
    emitted++;
  }

  return { events: emitted, remaining: changes.length - emitted };
}

// Serialized on-demand poll: the poll timer and the write routes share it so two
// listTree runs never overlap and a route-triggered refresh is not lost.
async function refresh(vaultId) {
  const entry = pollers.get(vaultId);

  if (!entry || entry.stopped) {
    return { skipped: true, events: 0 };
  }

  if (entry.refreshTask) {
    return entry.refreshTask;
  }

  entry.running = true;
  entry.refreshTask = pollOnce(vaultId, entry)
    .catch(() => ({ events: 0 }))
    .finally(() => {
      entry.running = false;
      entry.refreshTask = null;
    });

  return entry.refreshTask;
}

async function start(vaultId, backend, options = {}) {
  if (pollers.has(vaultId)) {
    return pollers.get(vaultId);
  }

  const requestedInterval = options.intervalMs || DEFAULT_INTERVAL_MS;

  // Register before the initial network await so disable can cancel startup.
  const entry = { backend, snapshot: null, intervalMs: requestedInterval, timer: null, running: false, refreshTask: null, stopped: false };
  pollers.set(vaultId, entry);
  let snapshot = null;

  // Seed the baseline immediately; a missing baseline would report every
  // existing file as created on the first poll.
  try {
    const listed = await backend.listTree();
    if (listed.stats?.truncated) throw new Error("WebDAV 目录扫描被截断");

    snapshot = snapshotOf(listed.tree);
  } catch (e) {
    console.warn("[webdav] Initial snapshot failed for", vaultId + ":", e.message);
  }

  if (entry.stopped) return entry;
  entry.snapshot = snapshot;

  // A crawl-based vault is slow per poll; backing off keeps the DAV server calm
  // without making the responsive (single-request) case wait.
  if (options.intervalMs === undefined && entry.snapshot !== null) {
    const crawlCost = entry.lastCostMs || 0;
    if (crawlCost > CRAWL_COST_MS) {
      entry.intervalMs = CRAWL_INTERVAL_MS;
    }
  }

  const arm = () => {
    entry.timer = setInterval(() => {
      if (entry.refreshTask) {
        return; // a slow poll must not stack up
      }
      refresh(vaultId).catch(() => {});
    }, entry.intervalMs);
    if (typeof entry.timer.unref === "function") entry.timer.unref();
  };
  arm();

  pollers.set(vaultId, entry);

  return entry;
}

function stop(vaultId) {
  const entry = pollers.get(vaultId);

  if (!entry) {
    return false;
  }

  entry.stopped = true;
  clearInterval(entry.timer);
  pollers.delete(vaultId);

  return true;
}

function stopAll() {
  for (const vaultId of Array.from(pollers.keys())) {
    stop(vaultId);
  }
}

module.exports = {
  start,
  refresh,
  markDeleted,
  stop,
  stopAll,
  diff,
  snapshotOf,
  pollOnce,
  DEFAULT_INTERVAL_MS,
  MIN_INTERVAL_MS,
  MAX_EVENTS_PER_POLL,
};
