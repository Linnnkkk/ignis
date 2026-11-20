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

// Wait after a completed scan. Each scan without changes doubles the idle
// interval. Changes and foregrounding can reset that interval, but multi-request
// listings also have a separate floor based on their measured PROPFIND count.
const DEFAULT_INTERVAL_MS = 10000;
const MIN_INTERVAL_MS = 3000;
const MAX_IDLE_INTERVAL_MS = 5 * 60 * 1000;
// Budget per vault for the watcher, leaving room for interactive reads/writes.
const LISTING_REQUESTS_PER_MINUTE = 6;
const MAX_TIMEOUT_MS = 2 ** 31 - 1;
const MAX_TRACKED_CLIENTS = 64;
// A mass change (branch switch, bulk import) would otherwise flood the socket.
const MAX_EVENTS_PER_POLL = 200;

const pollers = new Map(); // vaultId -> { timer, snapshot, backend, intervalMs }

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

// Every client page reports its visibility. Polling pauses only when at least
// one client reported and none is visible; clients that never report keep the
// previous always-poll behaviour.
function isPaused(entry) {
  if (!entry.clients || entry.clients.size === 0) return false;
  for (const visible of entry.clients.values()) {
    if (visible) return false;
  }
  return true;
}

function nextInterval(entry, result) {
  const base = entry.baseIntervalMs || entry.intervalMs;
  if (result && (result.events > 0 || result.remaining > 0)) return base;
  if (result && result.skipped) return entry.intervalMs;
  return Math.min(MAX_IDLE_INTERVAL_MS, Math.max(base, entry.intervalMs * 2));
}

function cooldownRemaining(entry) {
  return Math.max(0, (entry.nextScanAt || 0) - Date.now());
}

async function listForPoll(entry) {
  let retryAt = 0;
  const startedAt = Date.now();
  try {
    const listed = await entry.backend.listTree();
    const requests = listed.stats?.requests;
    if (Number.isSafeInteger(requests) && requests > 0) {
      const measured = requests > 1 ? requests * (60000 / LISTING_REQUESTS_PER_MINUTE) : 0;
      entry.costIntervalMs = listed.stats.truncated ? Math.max(entry.costIntervalMs || 0, measured) : measured;
    }
    if (listed.stats?.truncated) throw new Error("WebDAV 目录扫描被截断");
    return listed;
  } catch (e) {
    if (Number.isFinite(e.retryAt)) retryAt = e.retryAt;
    throw e;
  } finally {
    const finishedAt = Date.now();
    entry.lastCostMs = finishedAt - startedAt;
    entry.nextScanAt = Math.max(retryAt, finishedAt + (entry.costIntervalMs || 0));
  }
}

async function pollOnce(vaultId, entry) {
  if (entry.stopped || isPaused(entry) || !watcher.hasListeners(vaultId) || cooldownRemaining(entry) > 0) {
    return { skipped: true, events: 0 };
  }

  let listed;
  try {
    listed = await listForPoll(entry);
  } catch (e) {
    // A transient network failure must not reset the baseline, or the next
    // successful poll would report the whole vault as newly created.
    console.warn("[webdav] Poll failed for", vaultId + ":", e.message);
    return { error: "WebDAV poll failed", events: 0 }; // details stay in the server log
  }

  if (entry.stopped || !watcher.hasListeners(vaultId)) {
    return { skipped: true, events: 0 };
  }

  const next = snapshotOf(listed.tree);
  if (entry.snapshot === null) {
    entry.snapshot = next;
    return { events: 0, seeded: true };
  }
  const changes = diff(entry.snapshot, next);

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

  if (cooldownRemaining(entry) > 0) {
    return { skipped: true, events: 0 };
  }

  entry.running = true;
  entry.refreshTask = pollOnce(vaultId, entry)
    .catch(() => ({ events: 0 }))
    .finally(() => {
      entry.running = false;
      entry.refreshTask = null;
      // A manual refresh may have run while a periodic timer was armed.
      if (entry.timer !== null && cooldownRemaining(entry) > 0) entry.arm();
    });

  return entry.refreshTask;
}

async function start(vaultId, backend, options = {}) {
  if (pollers.has(vaultId)) {
    return pollers.get(vaultId);
  }

  const configuredInterval = Number(options.intervalMs);
  const requestedInterval = Math.max(MIN_INTERVAL_MS,
    Number.isFinite(configuredInterval) && configuredInterval > 0 ? configuredInterval : DEFAULT_INTERVAL_MS);

  // Register before the initial network await so disable can cancel startup.
  const entry = { backend, snapshot: null, intervalMs: requestedInterval, baseIntervalMs: requestedInterval,
    clients: new Map(), timer: null, running: false, refreshTask: null, stopped: false };
  pollers.set(vaultId, entry);

  const arm = (delay = entry.intervalMs) => {
    if (entry.stopped) return;
    clearTimeout(entry.timer);
    entry.timer = setTimeout(async () => {
      entry.timer = null;
      const result = await refresh(vaultId);
      entry.intervalMs = nextInterval(entry, result);
      arm();
    }, Math.min(MAX_TIMEOUT_MS, Math.max(delay, cooldownRemaining(entry))));
    if (typeof entry.timer.unref === "function") entry.timer.unref();
  };

  // Capture the persisted baseline before the live listing can update the mirror.
  const seed = async () => {
    let fallback;
    try {
      if (backend.canServeSnapshot?.()) fallback = backend.snapshotListing();
    } catch (e) {
      console.warn("[webdav] Could not read persisted snapshot for", vaultId + ":", e.message);
    }
    try {
      const listed = await listForPoll(entry);
      if (!entry.stopped) entry.snapshot = snapshotOf(listed.tree);
    } catch (e) {
      console.warn("[webdav] Initial snapshot failed for", vaultId + ":", e.message);
      if (!entry.stopped && fallback) entry.snapshot = snapshotOf(fallback.tree);
    }
    return { events: 0, seeded: entry.snapshot !== null };
  };

  // Refreshes received during startup join the seed. A second listing could
  // race the baseline or run before the first scan has established its cost.
  entry.refreshTask = seed().finally(() => {
    entry.refreshTask = null;
    if (entry.stopped) return;
    entry.arm = arm;
    arm();
  });
  await entry.refreshTask;
  return entry;
}

// Foregrounding resets idle backoff and asks for the earliest eligible poll.
function setVisibility(vaultId, clientId, visible) {
  const entry = pollers.get(vaultId);
  if (!entry || entry.stopped || typeof clientId !== "string" || !clientId) return false;
  const wasPaused = isPaused(entry);
  entry.clients.delete(clientId);
  entry.clients.set(clientId, Boolean(visible));
  while (entry.clients.size > MAX_TRACKED_CLIENTS) {
    entry.clients.delete(entry.clients.keys().next().value);
  }
  if (visible && entry.arm) {
    entry.intervalMs = entry.baseIntervalMs;
    if (cooldownRemaining(entry) > 0) {
      entry.arm(0);
    } else {
      clearTimeout(entry.timer);
      entry.timer = null;
      refresh(vaultId).finally(() => entry.arm());
    }
  } else if (!wasPaused && isPaused(entry)) {
    console.log(`[webdav] vault=${vaultId} all clients hidden; polling paused`);
  }
  return true;
}

function stop(vaultId) {
  const entry = pollers.get(vaultId);

  if (!entry) {
    return false;
  }

  entry.stopped = true;
  clearTimeout(entry.timer);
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
  setVisibility,
  stop,
  stopAll,
  diff,
  snapshotOf,
  pollOnce,
  DEFAULT_INTERVAL_MS,
  MIN_INTERVAL_MS,
  MAX_IDLE_INTERVAL_MS,
  MAX_EVENTS_PER_POLL,
  nextInterval,
};
