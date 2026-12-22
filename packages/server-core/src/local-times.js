const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

// ctimeMs here is inode change time, not Obsidian's creation time.
// The device number is left out: HarmonyOS mounts the shared folder (sharefs) under
// an anonymous one that changes on reboot, which would discard every record.
function fingerprint(s) {
  return [s.ino, s.birthtimeMs, s.ctimeMs, s.mtimeMs, s.size].join(":");
}

function sameFileAcrossRename(a, b) {
  // A rename can change inode ctime. Never relax this check on a normal read.
  return a.ino > 0 && a.ino === b.ino && a.dev === b.dev &&
    a.birthtimeMs === b.birthtimeMs && a.size === b.size && a.mtimeMs === b.mtimeMs;
}

function createLocalTimes(root, io = fs.promises) {
  const dir = root && path.join(root, "vt-times-v1");
  const key = (p) => crypto.createHash("sha256").update(path.resolve(p)).digest("hex");
  // One embedded process owns DATA_ROOT. Avoid a disk miss per untracked file.
  let known;
  const cache = new Map();

  function catalog() {
    if (!known) {
      try {
        known = new Set(fs.readdirSync(dir));
      } catch (err) {
        if (err.code !== "ENOENT") return null;
        known = new Set();
      }
    }
    return known;
  }

  function lookup(p, stat) {
    if (!dir || !p || !stat.isFile() || stat.dev == null || stat.ino == null) return;
    const id = key(p);
    if (catalog()?.has(id) === false) return;
    let record = cache.get(id);
    if (!record) {
      try {
        record = JSON.parse(fs.readFileSync(path.join(dir, id), "utf8"));
      } catch {
        return;
      }
      if (cache.size >= 32768) cache.clear();
      cache.set(id, record);
    }
    if (record?.physical === fingerprint(stat) &&
        Number.isSafeInteger(record.logical) && record.logical >= 0) {
      return record.logical;
    }
  }

  function visible(p, stat) {
    return lookup(p, stat) ?? stat.mtimeMs;
  }

  async function forget(p) {
    if (!dir) return;
    const id = key(p);
    if (catalog()?.has(id) === false) return;
    cache.delete(id);
    known?.delete(id);
    await io.unlink(path.join(dir, id)).catch((err) => {
      if (err.code !== "ENOENT") console.warn("[mtime] record cleanup failed");
    });
  }

  async function save(p, stat, logical) {
    const id = key(p);
    const dest = path.join(dir, id);
    const tmp = dest + "." + crypto.randomBytes(12).toString("hex") + ".tmp";
    const record = { physical: fingerprint(stat), logical };
    await io.mkdir(dir, { recursive: true, mode: 0o700 });
    try {
      await io.writeFile(tmp, JSON.stringify(record), { flag: "wx", mode: 0o600 });
      await io.rename(tmp, dest);
    } catch (error) {
      await io.unlink(tmp).catch(() => {});
      throw error;
    }
    known?.add(id);
    cache.delete(id);
  }

  async function set(p, atime, mtime) {
    if (!Number.isFinite(atime) || !Number.isFinite(mtime)) {
      throw Object.assign(new TypeError("Invalid times"), { code: "EINVAL" });
    }
    const before = dir && await io.lstat(p);
    try {
      await io.utimes(p, atime / 1000, mtime / 1000);
    } catch (err) {
      const logical = Math.round(mtime);
      if (err.code !== "EPERM" || !before?.isFile() || before.dev == null || !(before.ino > 0) ||
          mtime < 0 || !Number.isSafeInteger(logical)) throw err;
      const stat = await io.lstat(p);
      if (!stat.isFile() || fingerprint(before) !== fingerprint(stat)) throw err;
      await save(p, stat, logical);
      return { stat, mtime: logical };
    }
    await forget(p);
    const stat = await io.stat(p);
    return { stat, mtime: stat.mtimeMs };
  }

  // Only enumerate a subtree during explicit local moves/removals. Never
  // follow symlinks. Only mapped files need a before/after stat pair.
  async function collect(p, records) {
    const stat = await io.lstat(p);
    if (stat.isDirectory()) {
      for (const child of await io.readdir(p, { withFileTypes: true })) {
        const full = path.join(p, child.name);
        if (child.isDirectory() || (child.isFile() && known?.has(key(full)))) {
          await collect(full, records);
        }
      }
    } else if (stat.isFile() && known?.has(key(p))) {
      records.push({ p, stat, logical: lookup(p, stat) });
    }
  }

  async function relocate(from, to, commit) {
    if (!dir || !catalog()?.size || from === to) return commit();
    const records = [];
    try {
      await collect(from, records);
    } catch {
      // Bookkeeping must not prevent a permitted rename or delete.
      console.warn("[mtime] incomplete source snapshot");
    }
    const result = await commit();
    // A committed filesystem operation must never be reported as failed
    // because a private metadata record could not be updated.
    async function migrate({ p, stat, logical }) {
      try {
        if (to && logical !== undefined) {
          const dest = p === from ? to : path.join(to, path.relative(from, p));
          const after = await io.lstat(dest);
          if (after.isFile() && sameFileAcrossRename(stat, after)) {
            // Moving a parent normally leaves a child's entire fingerprint
            // intact. In that case just rename its validated private record.
            if (p !== from && fingerprint(stat) === fingerprint(after)) {
              const oldId = key(p);
              const newId = key(dest);
              await io.rename(path.join(dir, oldId), path.join(dir, newId));
              known.delete(oldId);
              known.add(newId);
              cache.delete(oldId);
              cache.delete(newId);
              return;
            }
            await save(dest, after, logical);
          }
        }
      } catch {
        console.warn("[mtime] using disk time at destination");
      }
      await forget(p);
    }
    // Bound open files and queued I/O on large folders.
    const pending = records.values();
    async function worker() {
      for (const record of pending) await migrate(record);
    }
    await Promise.all(Array.from({ length: Math.min(8, records.length) }, worker));
    return result;
  }

  function tracked(p) {
    return !!dir && !!catalog()?.has(key(p));
  }

  return { set, visible, forget, relocate, tracked, enabled: () => !!dir };
}

const localTimes = createLocalTimes(process.env.VITREUS_STATUS_FILE && process.env.DATA_ROOT);
module.exports = { createLocalTimes, localTimes };
