// In-memory metadata cache
// Populated from /api/fs/tree on startup, kept in sync via transport events.
// All stat/exists/readdir calls are served from this cache.

export class MetadataCache {
  constructor() {
    // Map<string, { type: 'file'|'directory', size: number, mtime: number, ctime: number }>
    this._entries = new Map();
    this._folders = new Map(); // parent -> ordered direct paths
  }

  // Populate from a server-provided tree object
  // tree shape: { "relative/path": { type, size, mtime, ctime }, ... }
  populate(tree) {
    this._entries.clear();
    this._folders.clear();
    for (const [path, meta] of Object.entries(tree)) {
      this.set(path, meta);
    }
  }

  has(path) {
    return this._entries.has(this._normalize(path));
  }

  get(path) {
    return this._entries.get(this._normalize(path)) || null;
  }

  set(path, meta) {
    const norm = this._normalize(path);
    if (!this._entries.has(norm)) {
      const parent = this._parent(norm);
      let paths = this._folders.get(parent);
      if (!paths) this._folders.set(parent, paths = new Set());
      paths.add(norm);
    }
    this._entries.set(norm, meta);
  }

  delete(path) {
    const norm = this._normalize(path);
    this._entries.delete(norm);
    const parent = this._parent(norm);
    const paths = this._folders.get(parent);
    if (paths) {
      paths.delete(norm);
      if (!paths.size) this._folders.delete(parent);
    }
  }

  _parent(path) {
    const slash = path.lastIndexOf("/");
    return slash < 0 ? "" : path.slice(0, slash);
  }

  // No eligibility is cached: content, pending reads, type and size may change.
  iterateFolder(dirPath) {
    return this._folders.get(this._normalize(dirPath))?.values() || [][Symbol.iterator]();
  }

  deleteSubtree(path) {
    const removed = this._subtree(this._normalize(path)).map(([key]) => key);

    for (const key of removed) {
      this.delete(key);
    }

    return removed;
  }

  rename(oldPath, newPath) {
    const oldNorm = this._normalize(oldPath);
    const newNorm = this._normalize(newPath);

    if (oldNorm === newNorm) {
      return [];
    }

    const moved = this._subtree(oldNorm);
    const cleared = this.deleteSubtree(newNorm);

    for (const [key, val] of moved) {
      this.delete(key);
      this.set(newNorm + key.slice(oldNorm.length), val);
    }

    return cleared;
  }

  // List direct children of a directory path
  readdir(dirPath) {
    const norm = this._normalize(dirPath);
    const prefix = norm === "" ? "" : norm + "/";
    const results = [];
    const seen = new Set();

    for (const key of this._entries.keys()) {
      if (prefix === "" || key.startsWith(prefix)) {
        const rest = key.slice(prefix.length);
        const slashIdx = rest.indexOf("/");
        const childName = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest;

        if (childName && !seen.has(childName)) {
          seen.add(childName);
          const childMeta = this._entries.get(prefix + childName);

          results.push({
            name: childName,
            type: childMeta?.type || (slashIdx >= 0 ? "directory" : "file"),
          });
        }
      }
    }
    return results;
  }

  get size() {
    return this._entries.size;
  }

  // Normalized keys of every entry, for callers that diff the cache against a fresh tree.
  keys() {
    return [...this._entries.keys()];
  }

  // Synchronous selection can stop early without copying the full vault tree.
  iterateKeys() {
    return this._entries.keys();
  }

  toStat(path) {
    const meta = this.get(path);

    if (!meta) {
      return null;
    }

    return {
      size: meta.size || 0,
      mtimeMs: meta.mtime || 0,
      ctimeMs: meta.mtime || 0, // ctimeMs (POSIX inode) must be set to mtime since meta.ctime is creation time not inode.
      atimeMs: meta.mtime || 0,
      birthtimeMs: meta.ctime || 0,
      mtime: new Date(meta.mtime || 0),
      ctime: new Date(meta.mtime || 0),
      atime: new Date(meta.mtime || 0),
      birthtime: new Date(meta.ctime || 0),
      isFile: () => meta.type === "file",
      isDirectory: () => meta.type === "directory",
      isSymbolicLink: () => false,
      isBlockDevice: () => false,
      isCharacterDevice: () => false,
      isFIFO: () => false,
      isSocket: () => false,
    };
  }

  _subtree(norm) {
    const prefix = norm + "/";

    return [...this._entries].filter(
      ([key]) => key === norm || key.startsWith(prefix),
    );
  }

  _normalize(p) {
    // Normalize slashes, remove leading and trailing slashes
    return (p || "")
      .replace(/\\/g, "/")
      .replace(/^\/+/, "")
      .replace(/\/+$/, "");
  }
}
