// Raw content only: transforms and caller-specific text/byte conversion stay at readFile.
const scopes = new WeakMap();

export function currentVaultId() {
  return globalThis.window?.__currentVaultId || "";
}

export function readCoordinator(contentCache, vaultId = currentVaultId()) {
  let vaults = scopes.get(contentCache);
  if (!vaults) scopes.set(contentCache, vaults = new Map());
  if (vaults.has(vaultId)) return vaults.get(vaultId);

  const reads = new Map();
  const queue = [];
  let backgroundFiles = 0;
  const keyFor = (path) => (path || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  function lookup(path) {
    const key = keyFor(path);
    const entry = reads.get(key);
    return entry?.version === contentCache.pathUpdates(key) ? entry : null;
  }
  function claim(path) {
    const key = keyFor(path);
    const existing = lookup(key);
    if (existing) return { ...existing, owner: false };
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    // Prefetch may have no foreground consumer, but failures must remain observable to joiners.
    promise.catch(() => {});
    const entry = { promise, version: contentCache.pathUpdates(key) };
    const finish = (content, error) => {
      if (reads.get(key) === entry) reads.delete(key);
      if (error) reject(error);
      else {
        contentCache.setFromServer(key, content, entry.version);
        resolve(content);
      }
    };
    entry.resolve = (content) => finish(content);
    entry.reject = (error) => finish(undefined, error);
    reads.set(key, entry);
    return { ...entry, owner: true };
  }
  function drain() {
    while (queue.length && backgroundFiles + queue[0].size <= 4) {
      const task = queue.shift();
      backgroundFiles += task.size;
      Promise.resolve().then(task.run).then(task.resolve, task.reject).finally(() => {
        backgroundFiles -= task.size;
        drain();
      });
    }
  }
  const coordinator = {
    claim,
    pending: (path) => lookup(path)?.promise || null,
    background(size, run) {
      return new Promise((resolve, reject) => {
        queue.push({ size, run, resolve, reject });
        drain();
      });
    },
  };
  vaults.set(vaultId, coordinator);
  return coordinator;
}
