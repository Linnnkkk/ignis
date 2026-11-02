// Persistent local mirror for one mounted WebDAV vault.
//
// The embedded server restarts with the app, so every in-memory cache is lost
// on each launch. Without this, every launch re-crawls the whole tree and
// re-downloads every file Obsidian reads. The mirror keeps, under the app's
// data root:
//
//   tree.json   the last complete listing (tree + dir mtimes + file ETags)
//   blobs/      file bodies, named by hash(path + validator)
//
// A body is reused only while its validator (strong ETag, else size+mtime)
// still matches the latest metadata, so a file changed on another device is
// fetched again once a crawl reports the new validator. Nothing here talks to
// the network; the backend decides when metadata is authoritative.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const SNAPSHOT_VERSION = 1;
const SNAPSHOT_FILE = "tree.json";
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const PERSIST_DELAY_MS = 2000;

function strongEtag(etag) {
  return typeof etag === "string" && /^"[^"]*"$/.test(etag) ? etag : "";
}

// null means "cannot validate", which disables body reuse for that file.
function validatorOf(meta) {
  if (!meta || meta.type !== "file") return null;
  if (meta.etag) return "e" + meta.etag + ":" + meta.size;
  return meta.mtime ? "s" + meta.size + ":" + meta.mtime : null;
}

function sameMeta(a, b) {
  return a.type === b.type && a.size === b.size && a.mtime === b.mtime &&
    a.ctime === b.ctime && (a.etag || "") === (b.etag || "");
}

function isInSubtree(rel, root) {
  return root === "" || rel === root || rel.startsWith(root + "/");
}

function writeAtomic(file, data) {
  const tmp = path.join(path.dirname(file), "." + path.basename(file) + "." + process.pid + "." + crypto.randomBytes(4).toString("hex") + ".tmp");
  return fs.promises.writeFile(tmp, data, { mode: 0o600 })
    .then(() => fs.promises.rename(tmp, file))
    .catch((e) => fs.promises.unlink(tmp).catch(() => {}).then(() => { throw e; }));
}

class WebdavMirror {
  constructor(dir) {
    this.dir = dir;
    this.blobDir = path.join(dir, "blobs");
    this.meta = new Map(); // rel -> { type, size, mtime, ctime, etag }
    this.rootMtime = 0;
    this.snapshotLoaded = false;
    this._persistTimer = null;
    this._persisting = Promise.resolve();
    this._dirty = false;
    try {
      fs.mkdirSync(this.blobDir, { recursive: true, mode: 0o700 });
    } catch (e) {
      console.warn("[webdav-mirror] cannot create cache dir:", e.message);
    }
    this._load();
  }

  _load() {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(path.join(this.dir, SNAPSHOT_FILE), "utf8"));
    } catch {
      return;
    }
    if (!parsed || parsed.version !== SNAPSHOT_VERSION || !parsed.tree || typeof parsed.tree !== "object") return;
    const etags = parsed.etags || {};
    const dirMtimes = parsed.dirMtimes || {};
    for (const [rel, node] of Object.entries(parsed.tree)) {
      if (!node || (node.type !== "file" && node.type !== "directory")) continue;
      this.meta.set(rel, node.type === "directory"
        ? { type: "directory", size: 0, mtime: Number(dirMtimes[rel]) || 0, ctime: 0, etag: "" }
        : { type: "file", size: Number(node.size) || 0, mtime: Number(node.mtime) || 0,
          ctime: Number(node.ctime) || Number(node.mtime) || 0, etag: strongEtag(etags[rel]) });
    }
    this.rootMtime = Number(dirMtimes[""]) || 0;
    this.snapshotLoaded = true;
  }

  hasSnapshot() {
    return this.snapshotLoaded;
  }

  // Same shape listTree returns, built from the persisted metadata.
  snapshotListing() {
    const tree = {};
    const dirMtimes = { "": this.rootMtime };
    const etags = {};
    for (const [rel, m] of this.meta) {
      if (m.type === "directory") {
        tree[rel] = { type: "directory" };
        dirMtimes[rel] = m.mtime;
      } else {
        tree[rel] = { type: "file", size: m.size, mtime: m.mtime, ctime: m.ctime };
        if (m.etag) etags[rel] = m.etag;
      }
    }
    return { tree, dirMtimes, etags, stats: { mode: "snapshot" } };
  }

  get(rel) {
    return this.meta.get(rel) || null;
  }

  validator(rel) {
    return validatorOf(this.meta.get(rel));
  }

  // A complete crawl is authoritative: it replaces all metadata.
  replaceFromListing(listed) {
    const next = new Map();
    const etags = listed.etags || {};
    const dirMtimes = listed.dirMtimes || {};
    for (const [rel, node] of Object.entries(listed.tree || {})) {
      next.set(rel, node.type === "directory"
        ? { type: "directory", size: 0, mtime: Number(dirMtimes[rel]) || 0, ctime: 0, etag: "" }
        : { type: "file", size: node.size || 0, mtime: node.mtime || 0,
          ctime: node.ctime || node.mtime || 0, etag: strongEtag(etags[rel]) });
    }
    let changed = next.size !== this.meta.size || (Number(dirMtimes[""]) || 0) !== this.rootMtime;
    if (!changed) {
      for (const [rel, m] of next) {
        const old = this.meta.get(rel);
        if (!old || !sameMeta(old, m)) { changed = true; break; }
      }
    }
    this.meta = next;
    this.rootMtime = Number(dirMtimes[""]) || 0;
    if (changed || !this.snapshotLoaded) {
      this.snapshotLoaded = true;
      this._schedulePersist(true);
    }
    return changed;
  }

  setFile(rel, info) {
    this.meta.set(rel, { type: "file", size: info.size || 0, mtime: info.mtime || 0,
      ctime: info.ctime || info.mtime || 0, etag: strongEtag(info.etag) });
    this._schedulePersist(false);
  }

  setDirectory(rel, mtime) {
    if (rel === "") return;
    this.meta.set(rel, { type: "directory", size: 0, mtime: mtime || 0, ctime: 0, etag: "" });
    this._schedulePersist(false);
  }

  deleteSubtree(rel) {
    let removed = false;
    for (const key of Array.from(this.meta.keys())) {
      if (isInSubtree(key, rel)) {
        this.meta.delete(key);
        removed = true;
      }
    }
    if (removed) this._schedulePersist(false);
  }

  _blobPath(rel, validator) {
    const name = crypto.createHash("sha256").update(rel + "\0" + validator).digest("hex").slice(0, 40);
    return path.join(this.blobDir, name);
  }

  // Returns the cached body only when it matches the current validator.
  async readBody(rel) {
    const m = this.meta.get(rel);
    const v = validatorOf(m);
    if (!v) return null;
    let body;
    try {
      body = await fs.promises.readFile(this._blobPath(rel, v));
    } catch {
      return null;
    }
    return body.length === m.size ? body : null;
  }

  // Stores a body under the validator it was fetched/written with.
  async writeBody(rel, body) {
    const m = this.meta.get(rel);
    const v = validatorOf(m);
    if (!v || !Buffer.isBuffer(body) || body.length !== m.size || body.length > MAX_BODY_BYTES) return;
    try {
      await writeAtomic(this._blobPath(rel, v), body);
    } catch (e) {
      console.warn("[webdav-mirror] cannot store body:", e.message);
    }
  }

  _schedulePersist(prune) {
    this._dirty = true;
    this._pruneWanted = this._pruneWanted || prune;
    if (this._persistTimer) return;
    this._persistTimer = setTimeout(() => {
      this._persistTimer = null;
      this.flush().catch(() => {});
    }, PERSIST_DELAY_MS);
    if (typeof this._persistTimer.unref === "function") this._persistTimer.unref();
  }

  flush() {
    if (this._persistTimer) {
      clearTimeout(this._persistTimer);
      this._persistTimer = null;
    }
    this._persisting = this._persisting.then(async () => {
      if (!this._dirty) return;
      this._dirty = false;
      const prune = this._pruneWanted;
      this._pruneWanted = false;
      const listing = this.snapshotListing();
      try {
        await writeAtomic(path.join(this.dir, SNAPSHOT_FILE), JSON.stringify({
          version: SNAPSHOT_VERSION, savedAt: Date.now(),
          tree: listing.tree, dirMtimes: listing.dirMtimes, etags: listing.etags,
        }));
      } catch (e) {
        this._dirty = true;
        console.warn("[webdav-mirror] cannot persist snapshot:", e.message);
        return;
      }
      if (prune) await this._prune();
    });
    return this._persisting;
  }

  // Drops bodies no longer referenced by the current metadata.
  async _prune() {
    const keep = new Set();
    for (const [rel, m] of this.meta) {
      const v = validatorOf(m);
      if (v) keep.add(path.basename(this._blobPath(rel, v)));
    }
    let names;
    try {
      names = await fs.promises.readdir(this.blobDir);
    } catch {
      return;
    }
    await Promise.all(names.filter((n) => !n.startsWith(".") && !keep.has(n))
      .map((n) => fs.promises.unlink(path.join(this.blobDir, n)).catch(() => {})));
  }
}

module.exports = { WebdavMirror, validatorOf, strongEtag, MAX_BODY_BYTES };
