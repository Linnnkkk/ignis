const express = require("express");
// Routed fs: paths under a mounted WebDAV vault go to that backend, everything
// else falls through to Node's fs. See webdav/vault-fs.js.
const fs = require("../webdav/vault-fs");
const path = require("path");
const archiver = require("archiver");
const config = require("../config");
const {
  localTimes,
  writeCoalescer,
  watcher,
  encodeContentDispositionFilename,
  resolveVaultPath,
  toVaultRel,
  sanitizeError,
  creationTime,
} = require("@ignis/server-core");
const {
  writeCoalesced,
  getPending,
  estimateSize,
  pendingBuffer,
  flushPending,
  flushPendingSubtree,
  supersedePending,
  supersedePendingSubtree,
} = writeCoalescer;
const bootstrapCache = require("../cache");
const { backendForPath, backendForVaultId } = require("../webdav/registry");
const { runBackgroundRead } = require("../webdav/background-reads");

// Coalesced writes must travel the same dispatcher as the routes, otherwise a
// write to a mounted WebDAV vault lands on the empty mount point instead.
writeCoalescer.setFs(fs);

const router = express.Router();

// Vitreus 隐藏实例（速记/卡片浮层里不可见的精简 Obsidian）：只许它写笔记，
// 对 .obsidian/ 的写入一律回成功但不落盘，避免它的工作区/插件列表覆盖主 App 与其他设备的配置。
const HEADLESS_HEADER = "x-vitreus-headless";
const HEADLESS_WRITES = new Set([
  "POST /writeFile", "POST /writeFileChunk", "POST /appendFile", "POST /mkdir", "POST /rename",
  "POST /copyFile", "POST /utimes", "DELETE /unlink", "DELETE /rmdir", "DELETE /rm",
  "POST /trash",
]);
function isConfigPath(p) {
  if (typeof p !== "string") return false;
  const rel = p.replace(/\\/g, "/").replace(/^\/+/, "");
  return rel === ".obsidian" || rel.startsWith(".obsidian/");
}
function headlessConfigWrite(req) {
  if (req.get(HEADLESS_HEADER) !== "1" || !HEADLESS_WRITES.has(req.method + " " + req.path)) return false;
  const b = req.body || {};
  const q = req.query || {};
  return [b.path, q.path, b.oldPath, b.newPath, b.src, b.dest].some(isConfigPath);
}
router.use((req, res, next) => {
  if (!headlessConfigWrite(req)) return next();
  if (req.path === "/writeFile") {
    const content = typeof req.body.content === "string" ? req.body.content : "";
    const size = Buffer.byteLength(content, req.body.base64 ? "base64" : "utf-8");
    return res.json({ ok: true, mtime: Date.now(), size });
  }
  if (req.path === "/utimes") {
    const mtime = Number(req.body.mtime) || Date.now();
    return res.json({ type: "file", mtime, ctime: mtime });
  }
  if (req.path === "/writeFileChunk" && req.body.action === "start") {
    return res.json({ ok: true, id: "vitreus-headless-discard" });
  }
  return res.json({ ok: true });
});
router._headlessConfigWrite = headlessConfigWrite;

// Resolve the vault root for a request. Reads vault ID from query or body.
function getVaultRoot(req, res) {
  const vaultId = req.query.vault || req.body?.vault || config.defaultVaultId;
  const vaultPath = config.getVaultPath(vaultId);

  if (!vaultPath) {
    res
      .status(404)
      .json({ error: "Vault not found", code: "ENOVAULT", id: vaultId });
    return null;
  }

  req._vaultId = vaultId;
  return vaultPath;
}

function toRelative(vaultRoot, resolved) {
  return toVaultRel(path.relative(vaultRoot, resolved));
}

function isInTrash(p) {
  return p === ".trash" || p.startsWith(".trash/");
}

function isUntracked(p) {
  // .trash is always tracked.
  return watcher.isIgnoredPath(p) && !isInTrash(p);
}

function isApplicable(event) {
  return (
    !isUntracked(event.path) && !(event.toPath && isUntracked(event.toPath))
  );
}

// notify rename to or from untracked directory
async function renameEvent(fromPath, toPath, toResolved) {
  const fromUntracked = isUntracked(fromPath);
  const toUntracked = isUntracked(toPath);

  if (fromUntracked === toUntracked) {
    return { type: "rename", path: fromPath, toPath };
  }

  if (toUntracked) {
    return { type: "deleted", path: fromPath };
  }

  const stat = await fs.promises.stat(toResolved).catch(() => null);

  if (!stat) {
    return [];
  }

  return stat.isDirectory()
    ? { type: "folder-created", path: toPath }
    : { type: "created", path: toPath };
}

async function applyToTree(req, events) {
  if (!req._vaultId) {
    return;
  }

  const vaultId = req._vaultId;
  let batch = null;

  try {
    batch = [].concat(await events).filter(isApplicable);

    if (batch.length === 0) {
      return;
    }

    await bootstrapCache.applyMutation(vaultId, batch);

    // The remote poller publishes normalized changes through the watcher.
    // Do not re-emit route mutations here: cache listeners would apply them a
    // second time, and route rename events are not the client wire protocol.
  } catch (e) {
    const paths = batch ? batch.map((event) => event.path).join(", ") : "";

    console.warn(
      `[bootstrap] route apply failed on vault ${vaultId}${paths ? ` for ${paths}` : ""}:`,
      e.message,
    );
  }
}

async function bufferedWriteEvent(resolved, rel, result) {
  const diskStat = await fs.promises.stat(resolved).catch(() => null);

  return {
    type: "modified",
    path: rel,
    stat: {
      size: result.size,
      mtime: result.mtime,
      ctime: diskStat ? creationTime(diskStat) : result.mtime,
    },
  };
}

function guardPath(req, res, source = "query") {
  const vaultRoot = getVaultRoot(req, res);

  if (!vaultRoot) {
    return null;
  }

  const p = source === "body" ? req.body?.path : req.query.path;

  if (p === undefined || p === null) {
    res.status(400).json({ error: "Missing path parameter", code: "EINVAL" });
    return null;
  }

  // Empty string = vault root, which is valid
  const resolved = resolveVaultPath(vaultRoot, p);

  if (!resolved) {
    res.status(403).json({ error: "Path traversal rejected", code: "EACCES" });
    return null;
  }

  req._vaultRoot = vaultRoot;
  return resolved;
}

// GET /api/fs/stat?path=...
router.get("/stat", async (req, res) => {
  const resolved = guardPath(req, res);

  if (!resolved) {
    return;
  }

  try {
    // If a coalesced write is pending, report its size instead of stale disk data
    const buffered = getPending(resolved);

    if (buffered) {
      const diskStat = await fs.promises.stat(resolved).catch(() => null);
      const size = estimateSize(buffered.data, buffered.encoding);

      res.json({
        type: "file",
        size,
        mtime: Date.now(),
        ctime: diskStat ? creationTime(diskStat) : Date.now(),
      });

      return;
    }

    const stat = await fs.promises.stat(resolved);
    const mtime = localTimes.visible(resolved, stat);

    res.json({
      type: stat.isDirectory() ? "directory" : "file",
      size: stat.size,
      mtime,
      ctime: creationTime(stat, mtime),
    });
  } catch (e) {
    res.status(e.code === "ENOENT" ? 404 : 500).json(sanitizeError(e));
  }
});

// GET /api/fs/readFile?path=...&encoding=...
router.get("/readFile", async (req, res) => {
  const resolved = guardPath(req, res);

  if (!resolved) {
    return;
  }

  try {
    const stat = await fs.promises.stat(resolved);

    if (stat.isDirectory()) {
      return res.status(400).json({
        error: "EISDIR: illegal operation on a directory",
        code: "EISDIR",
      });
    }

    // Serve buffered content if a coalesced write is pending for this path
    const buffered = getPending(resolved);

    if (buffered) {
      const encoding = req.query.encoding;

      if (encoding === "utf8" || encoding === "utf-8") {
        res.type("text/plain").send(buffered.data);
      } else {
        res.type("application/octet-stream").send(buffered.data);
      }

      return;
    }

    const encoding = req.query.encoding;

    // 插件（.js/.css）和其它静态内容用 ETag + 条件请求：文件没变就回 304，
    // 浏览器不必重新下载。之前这里没有任何缓存头，每次打开远程库都要把插件
    // 重新拉一遍，这也是反复打开很慢的主要原因。笔记正文同样受益：改动后
    // mtime/size 变化自然让 ETag 失效。
    const etag = '"' + stat.size.toString(16) + "-" + Math.floor(stat.mtimeMs).toString(16) + '"';
    res.set("ETag", etag);
    res.set("Cache-Control", "private, no-cache");
    if (req.headers["if-none-match"] === etag) {
      return res.status(304).end();
    }

    if (encoding === "utf8" || encoding === "utf-8") {
      const data = await fs.promises.readFile(resolved, "utf-8");

      res.type("text/plain").send(data);
    } else {
      const data = await fs.promises.readFile(resolved);

      res.type("application/octet-stream").send(data);
    }
  } catch (e) {
    res.status(e.code === "ENOENT" ? 404 : 500).json(sanitizeError(e));
  }
});

// Large binary writes use bounded chunks and an atomic rename, never a whole-file JSON body.
const uploads = new Map();
const UPLOAD_CHUNK_BYTES = 1024 * 1024;
const UPLOAD_MAX_BYTES = 2 * 1024 * 1024 * 1024;
const UPLOAD_IDLE_MS = 10 * 60 * 1000;

async function discardUpload(id) {
  const upload = uploads.get(id);
  if (!upload) return;
  uploads.delete(id);
  clearTimeout(upload.timer);
  await fs.promises.unlink(upload.temp).catch(() => {});
}

function refreshUpload(id, upload) {
  clearTimeout(upload.timer);
  upload.timer = setTimeout(() => {
    if (upload.busy) refreshUpload(id, upload);
    else discardUpload(id).catch(() => {});
  }, UPLOAD_IDLE_MS);
  upload.timer.unref();
}

router.post("/writeFileChunk", async (req, res) => {
  const resolved = guardPath(req, res, "body");
  if (!resolved) return;
  const { action, id, size, offset, content } = req.body;
  if (action === "start") {
    if (!Number.isSafeInteger(size) || size < 0 || size > UPLOAD_MAX_BYTES || uploads.size >= 16) {
      return res.status(400).json({ error: "Invalid upload size or too many uploads" });
    }
    try {
      await fs.promises.mkdir(path.dirname(resolved), { recursive: true });
      const token = require("crypto").randomBytes(24).toString("hex");
      const temp = path.join(path.dirname(resolved), ".ignis-upload-" + token);
      await fs.promises.writeFile(temp, Buffer.alloc(0), { flag: "wx", mode: 0o600 });
      const upload = { temp, resolved, vaultId: req._vaultId, size, offset: 0, busy: false, timer: null };
      uploads.set(token, upload);
      refreshUpload(token, upload);
      return res.json({ ok: true, id: token });
    } catch (e) {
      return res.status(500).json(sanitizeError(e));
    }
  }
  const upload = uploads.get(id);
  if (!upload || upload.resolved !== resolved || upload.vaultId !== req._vaultId) {
    return res.status(404).json({ error: "Upload not found" });
  }
  if (upload.busy) return res.status(409).json({ error: "Upload busy" });
  upload.busy = true;
  refreshUpload(id, upload);
  try {
    if (action === "cancel") {
      await discardUpload(id);
      return res.json({ ok: true });
    }
    if (action === "chunk") {
      if (offset !== upload.offset || typeof content !== "string" ||
          content.length > Math.ceil(UPLOAD_CHUNK_BYTES / 3) * 4) {
        return res.status(400).json({ error: "Invalid upload chunk" });
      }
      const data = Buffer.from(content, "base64");
      if (data.length === 0 || data.length > UPLOAD_CHUNK_BYTES || upload.offset + data.length > upload.size) {
        return res.status(400).json({ error: "Invalid upload chunk size" });
      }
      await fs.promises.appendFile(upload.temp, data);
      upload.offset += data.length;
      return res.json({ ok: true, offset: upload.offset });
    }
    if (action === "finish") {
      if (upload.offset !== upload.size) return res.status(400).json({ error: "Incomplete upload" });
      await flushPending(resolved);
      await fs.promises.rename(upload.temp, resolved);
      uploads.delete(id);
      clearTimeout(upload.timer);
      const stat = await fs.promises.stat(resolved);
      applyToTree(req, { type: "modified", path: toRelative(req._vaultRoot, resolved) });
      const reply = { ok: true, mtime: stat.mtimeMs, size: stat.size };
      if (!backendForPath(resolved) && localTimes.tracked(resolved)) {
        reply.ctime = creationTime(stat);
      }
      return res.json(reply);
    }
    return res.status(400).json({ error: "Invalid upload action" });
  } catch (e) {
    await discardUpload(id);
    return res.status(500).json(sanitizeError(e));
  } finally {
    upload.busy = false;
  }
});

// Queue writes and deletes before any asynchronous work, including mkdir.
// Only adjacent deletes may share an operation: a write between them must run.
const pathMutations = new Map();
function queuePathMutation(resolved, type, fn) {
  const previous = pathMutations.get(resolved);
  if (type === "unlink" && previous?.type === "unlink") return previous.operation;

  const operation = previous
    ? previous.operation.catch(() => {}).then(fn)
    : Promise.resolve().then(fn);
  const entry = { type, operation };
  pathMutations.set(resolved, entry);
  operation.finally(() => {
    if (pathMutations.get(resolved) === entry) pathMutations.delete(resolved);
  }).catch(() => {});
  return operation;
}

// POST /api/fs/writeFile { path, content, encoding?, base64?, vault? }
router.post("/writeFile", async (req, res) => {
  const resolved = guardPath(req, res, "body");

  if (!resolved) {
    return;
  }

  try {
    const result = await queuePathMutation(resolved, "write", async () => {
      // Ensure parent directory exists
      const dir = path.dirname(resolved);
      await fs.promises.mkdir(dir, { recursive: true });

      const encoding = req.body.encoding || "utf-8";
      let data = req.body.content;

      if (req.body.base64) {
        data = Buffer.from(req.body.content, "base64");
      }

      const written = await writeCoalesced(resolved, data, encoding);
      // The cached creation time may have been clamped to the previous
      // historical mtime. Recover disk birth time before the next touch.
      if (!backendForPath(resolved) && localTimes.tracked(resolved)) {
        const stat = await fs.promises.stat(resolved).catch(() => null);
        if (stat) return { ...written, ctime: creationTime(stat, written.mtime) };
      }
      return written;
    });
    const rel = toRelative(req._vaultRoot, resolved);
    const buffered = getPending(resolved) !== null;

    res.json({ ok: true, mtime: result.mtime, size: result.size, ctime: result.ctime });

    applyToTree(
      req,
      buffered
        ? bufferedWriteEvent(resolved, rel, result)
        : { type: "modified", path: rel },
    );
  } catch (e) {
    res.status(500).json(sanitizeError(e));
  }
});

// POST /api/fs/appendFile { path, content, base64?, vault? }
router.post("/appendFile", async (req, res) => {
  const resolved = guardPath(req, res, "body");

  if (!resolved) {
    return;
  }

  try {
    const data = req.body.base64
      ? Buffer.from(req.body.content, "base64")
      : req.body.content;

    await flushPending(resolved);
    await fs.promises.appendFile(resolved, data, "utf-8");

    const rel = toRelative(req._vaultRoot, resolved);

    res.json({ ok: true });

    applyToTree(req, { type: "modified", path: rel });
  } catch (e) {
    res.status(500).json(sanitizeError(e));
  }
});

// POST /api/fs/mkdir { path, recursive?, vault? }
router.post("/mkdir", async (req, res) => {
  const resolved = guardPath(req, res, "body");

  if (!resolved) {
    return;
  }

  try {
    await supersedePending(resolved, () =>
      fs.promises.mkdir(resolved, { recursive: !!req.body.recursive }),
    );

    const rel = toRelative(req._vaultRoot, resolved);

    res.json({ ok: true });

    applyToTree(req, { type: "folder-created", path: rel });
  } catch (e) {
    res.status(500).json(sanitizeError(e));
  }
});

// POST /api/fs/rename { oldPath, newPath, vault? }
router.post("/rename", async (req, res) => {
  const vaultRoot = getVaultRoot(req, res);

  if (!vaultRoot) {
    return;
  }

  if (!req.body?.oldPath || !req.body?.newPath) {
    return res
      .status(400)
      .json({ error: "Missing oldPath or newPath", code: "EINVAL" });
  }

  const oldResolved = resolveVaultPath(vaultRoot, req.body.oldPath);
  const newResolved = resolveVaultPath(vaultRoot, req.body.newPath);

  if (!oldResolved || !newResolved) {
    return res.status(403).json({ error: "Invalid path", code: "EACCES" });
  }

  try {
    await flushPendingSubtree(oldResolved);
    // Drop the destination's buffer so a stale write cannot land on the renamed file.
    const commit = () => fs.promises.rename(oldResolved, newResolved);
    await supersedePending(newResolved, () =>
      backendForPath(oldResolved) || backendForPath(newResolved)
        ? commit()
        : localTimes.relocate(oldResolved, newResolved, commit),
    );

    res.json({ ok: true });

    applyToTree(
      req,
      renameEvent(
        toRelative(vaultRoot, oldResolved),
        toRelative(vaultRoot, newResolved),
        newResolved,
      ),
    );
  } catch (e) {
    res.status(500).json(sanitizeError(e));
  }
});

// POST /api/fs/copyFile { src, dest, vault? }
router.post("/copyFile", async (req, res) => {
  const vaultRoot = getVaultRoot(req, res);

  if (!vaultRoot) {
    return;
  }

  if (!req.body?.src || !req.body?.dest) {
    return res
      .status(400)
      .json({ error: "Missing src or dest", code: "EINVAL" });
  }

  const srcResolved = resolveVaultPath(vaultRoot, req.body.src);
  const destResolved = resolveVaultPath(vaultRoot, req.body.dest);

  if (!srcResolved || !destResolved) {
    return res.status(403).json({ error: "Invalid path", code: "EACCES" });
  }

  try {
    await flushPending(srcResolved);
    await supersedePending(destResolved, () =>
      fs.promises.copyFile(srcResolved, destResolved),
    );

    res.json({ ok: true });

    applyToTree(req, {
      type: "modified",
      path: toRelative(vaultRoot, destResolved),
    });
  } catch (e) {
    res.status(500).json(sanitizeError(e));
  }
});

// DELETE /api/fs/unlink?path=...
router.delete("/unlink", async (req, res) => {
  const resolved = guardPath(req, res);

  if (!resolved) {
    return;
  }

  const rel = toRelative(req._vaultRoot, resolved);

  try {
    await queuePathMutation(resolved, "unlink", () =>
      supersedePending(resolved, () =>
        fs.promises.unlink(resolved).catch((e) => {
          if (e.code !== "ENOENT") throw e;
        }).then(() => {
          if (!backendForPath(resolved)) return localTimes.forget(resolved);
        }),
      ),
    );

    res.json({ ok: true });

    applyToTree(req, { type: "deleted", path: rel });
  } catch (e) {
    res.status(500).json(sanitizeError(e));
  }
});

// POST /api/fs/trash {vault, path}: Obsidian's "move to system trash".
// Local vaults: <vault root>/Vitreus 回收站/<vault>/<deleted on YYYY-MM-DD>/<path>,
// visible in the file manager and emptied after TRASH_KEEP_DAYS. WebDAV vaults
// answer 409 so the client falls back to the vault's own .trash.
const TRASH_KEEP_DAYS = 30;
const realFs = require("fs");

function trashDay(date) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

async function freeTrashTarget(target) {
  const ext = path.extname(target);
  const stem = target.slice(0, target.length - ext.length);

  for (let n = 1; ; n++) {
    const candidate = n === 1 ? target : `${stem} ${n}${ext}`;

    try {
      await realFs.promises.lstat(candidate);
    } catch (e) {
      if (e.code === "ENOENT") return candidate;
      throw e;
    }
  }
}

router.post("/trash", async (req, res) => {
  const resolved = guardPath(req, res, "body");

  if (!resolved) {
    return;
  }

  const rel = toRelative(req._vaultRoot, resolved);

  if (!rel || backendForPath(resolved)) {
    return res.status(409).json({ error: "Not available for this vault", code: "EREMOTE" });
  }

  try {
    const day = path.join(config.vaultRoot, config.TRASH_BIN_NAME, req._vaultId, trashDay(new Date()));
    const target = await freeTrashTarget(path.join(day, rel));

    await flushPendingSubtree(resolved);
    await supersedePendingSubtree(resolved, async () => {
      await realFs.promises.mkdir(path.dirname(target), { recursive: true });
      await localTimes.relocate(resolved, null, () => realFs.promises.rename(resolved, target));
    });

    res.json({ ok: true });

    applyToTree(req, { type: "deleted", path: rel });
  } catch (e) {
    res.status(e.code === "ENOENT" ? 404 : 500).json(sanitizeError(e));
  }
});

// Drops day folders older than TRASH_KEEP_DAYS, then emptied vault folders.
async function purgeTrashBin(now = new Date()) {
  const bin = path.join(config.vaultRoot, config.TRASH_BIN_NAME);
  const oldest = trashDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - TRASH_KEEP_DAYS));
  let vaults;

  try {
    vaults = await realFs.promises.readdir(bin, { withFileTypes: true });
  } catch {
    return;
  }

  for (const vault of vaults) {
    if (!vault.isDirectory()) continue;

    const dir = path.join(bin, vault.name);

    for (const day of await realFs.promises.readdir(dir).catch(() => [])) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(day) && day < oldest) {
        await realFs.promises.rm(path.join(dir, day), { recursive: true, force: true }).catch(() => {});
      }
    }

    if ((await realFs.promises.readdir(dir).catch(() => [null])).length === 0) {
      await realFs.promises.rmdir(dir).catch(() => {});
    }
  }
}

setTimeout(() => {
  purgeTrashBin().catch(() => {});
  setInterval(() => purgeTrashBin().catch(() => {}), 24 * 60 * 60 * 1000).unref();
}, 60 * 1000).unref();

// DELETE /api/fs/rmdir?path=...
router.delete("/rmdir", async (req, res) => {
  const resolved = guardPath(req, res);

  if (!resolved) {
    return;
  }

  try {
    await supersedePendingSubtree(resolved, () => fs.promises.rmdir(resolved));

    const rel = toRelative(req._vaultRoot, resolved);

    res.json({ ok: true });

    applyToTree(req, { type: "deleted", path: rel });
  } catch (e) {
    res.status(500).json(sanitizeError(e));
  }
});

// DELETE /api/fs/rm?path=...&recursive=true
router.delete("/rm", async (req, res) => {
  const resolved = guardPath(req, res);

  if (!resolved) {
    return;
  }

  try {
    const recursive = req.query.recursive === "true";
    const commit = () => fs.promises.rm(resolved, { recursive });
    const remove = () => backendForPath(resolved)
      ? commit()
      : localTimes.relocate(resolved, null, commit);

    if (recursive) {
      await supersedePendingSubtree(resolved, remove);
    } else {
      await supersedePending(resolved, remove);
    }

    const rel = toRelative(req._vaultRoot, resolved);

    res.json({ ok: true });

    applyToTree(req, { type: "deleted", path: rel });
  } catch (e) {
    res.status(500).json(sanitizeError(e));
  }
});

router.get("/access", async (req, res) => {
  const resolved = guardPath(req, res);

  if (!resolved) {
    return;
  }

  try {
    await fs.promises.access(resolved);

    res.json({ ok: true });
  } catch (e) {
    res.status(e.code === "ENOENT" ? 404 : 500).json(sanitizeError(e));
  }
});

// POST /api/fs/utimes { path, atime, mtime, vault? }
router.post("/utimes", async (req, res) => {
  const resolved = guardPath(req, res, "body");

  if (!resolved) {
    return;
  }

  try {
    // A mounted WebDAV vault: waiting for the pending write to reach the server
    // and then a PROPPATCH (which most servers ignore for getlastmodified) puts
    // several remote round trips on Obsidian's serial adapter queue for every
    // plugin settings save. Answer from local state and finish in order behind
    // this path's writes.
    if (backendForPath(resolved)) {
      const buffered = getPending(resolved);
      let size;
      let ctime;
      if (buffered) {
        size = estimateSize(buffered.data, buffered.encoding);
      } else {
        const current = await fs.promises.stat(resolved);
        if (current.isDirectory()) {
          res.json({ type: "directory" });
          return;
        }
        size = current.size;
        ctime = creationTime(current);
      }
      const times = { size, mtime: Number(req.body.mtime), ctime: ctime || Number(req.body.mtime) };
      res.json({ type: "file", ...times });
      queuePathMutation(resolved, "utimes", async () => {
        await flushPending(resolved);
        await fs.promises.utimes(resolved, req.body.atime / 1000, req.body.mtime / 1000);
      }).catch((e) => console.warn("[webdav] background utimes failed:", e.message));
      applyToTree(req, { type: "modified", path: toRelative(req._vaultRoot, resolved), stat: times });
      return;
    }

    const { stat, mtime } = await queuePathMutation(resolved, "utimes", async () => {
      await flushPending(resolved);
      return localTimes.set(resolved, req.body.atime, req.body.mtime);
    });

    if (stat.isDirectory()) {
      res.json({ type: "directory" });
      return;
    }

    const times = {
      size: stat.size,
      mtime,
      ctime: creationTime(stat, mtime),
    };

    res.json({ type: "file", ...times });

    applyToTree(req, {
      type: "modified",
      path: toRelative(req._vaultRoot, resolved),
      stat: times,
    });
  } catch (e) {
    res.status(e.code === "ENOENT" ? 404 : 500).json(sanitizeError(e));
  }
});

// POST /api/fs/batch-read { paths, vault } - bulk read text file contents
// Used by the indexer pre-fetcher to avoid N round trips during startup.
router.post("/batch-read", async (req, res) => {
  const vaultRoot = getVaultRoot(req, res);

  if (!vaultRoot) {
    return;
  }

  const paths = Array.isArray(req.body?.paths) ? req.body.paths : [];

  // The indexer prefetcher (the only caller) batches at 50, so a much larger list is not legitimate.
  if (paths.length > 1000) {
    return res
      .status(400)
      .json({ error: "too many paths in batch-read", code: "EINVAL" });
  }

  if (paths.length === 0) {
    return res.json({ files: {} });
  }

  const files = {};

  await Promise.all(
    paths.map(async (relPath) => {
      const resolved = resolveVaultPath(vaultRoot, relPath);

      if (!resolved) {
        return;
      }

      try {
        const buffered = getPending(resolved);

        if (buffered) {
          if (typeof buffered.data === "string") {
            files[relPath] = buffered.data;
          } else if (
            buffered.encoding === "utf8" ||
            buffered.encoding === "utf-8"
          ) {
            files[relPath] = buffered.data.toString("utf-8");
          }
          return;
        }

        const remote = req.body?.background === true ? backendForPath(resolved) : null;
        const read = () => fs.promises.readFile(resolved, "utf-8");
        const data = remote
          ? await runBackgroundRead(remote.backend, read)
          : await read();
        files[relPath] = data;
      } catch {
        // Skip unreadable files silently. The client falls back to a
        // normal readFile when a path isn't in the response.
      }
    }),
  );

  res.json({ files });
});

// GET /api/fs/tree?vault=... returns the full recursive file tree with metadata
router.get("/tree", async (req, res) => {
  const vaultRoot = getVaultRoot(req, res);

  if (!vaultRoot) {
    return;
  }

  try {
    // Vitreus widget picker: ?fresh=1 on a WebDAV vault lists the server now.
    // The cached tree only follows remote changes while an Obsidian page polls.
    const remote = req.query.fresh === "1" ? backendForVaultId(req._vaultId) : null;
    if (remote) {
      const listed = await remote.listTree();
      res.setHeader("Cache-Control", "no-store");
      return res.json(listed.tree);
    }

    // grab the tree from the bootstrap cache.
    const entry = await bootstrapCache.getOrBuild(req._vaultId);

    if (!entry) {
      return res
        .status(404)
        .json({ error: "Vault not found", code: "ENOVAULT" });
    }

    res.setHeader("Cache-Control", "no-store");
    res.setHeader("ETag", entry.etag);

    if (req.headers["if-none-match"] === entry.etag) {
      return res.status(304).end();
    }

    res.json(entry.response.tree);
  } catch (e) {
    res.status(500).json(sanitizeError(e));
  }
});

// Streams a file out of a mounted WebDAV vault. Range is forwarded verbatim so
// media/PDF attachments are read in slices instead of being buffered whole.
async function pipeRemoteFile(req, res, remote, filename) {
  let start;
  let end;

  const range = req.headers.range;

  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());

    // Suffix ranges ("bytes=-500") would need the size up front; fall back to a
    // full response rather than guessing wrong.
    if (m && m[1] !== "") {
      start = Number(m[1]);
      end = m[2] === "" ? undefined : Number(m[2]);
    }
  }

  const { status, headers, stream } = await remote.backend.openReadStream(
    remote.rel,
    { start, end },
  );

  if (status === 404) {
    stream.resume();
    res.status(404).json({ error: "ENOENT: no such file", code: "ENOENT" });
    return;
  }

  if (status !== 200 && status !== 206) {
    stream.resume();
    res.status(status >= 400 ? status : 502).json({ error: "WebDAV read failed", status });
    return;
  }

  res.status(status);
  res.setHeader("Accept-Ranges", "bytes");
  // res.type() sets the header itself and returns the response object.
  res.type(path.extname(filename) || ".bin");

  if (headers["content-range"]) {
    res.setHeader("Content-Range", headers["content-range"]);
  }

  if (headers["content-length"]) {
    res.setHeader("Content-Length", headers["content-length"]);
  }

  if (headers.etag) {
    res.setHeader("ETag", headers.etag);
  }

  stream.on("error", () => res.destroy());
  res.on("close", () => stream.destroy());
  stream.pipe(res);
}

// GET /api/fs/download?path=...&vault=...
router.get("/download", async (req, res) => {
  const resolved = guardPath(req, res);

  if (!resolved) {
    return;
  }

  try {
    const filename = path.basename(resolved);
    const buffered = getPending(resolved);

    if (buffered) {
      const body = pendingBuffer(buffered.data, buffered.encoding);

      res.setHeader(
        "Content-Disposition",
        encodeContentDispositionFilename(filename),
      );
      res.setHeader("Content-Type", "application/octet-stream");
      return res.send(body);
    }

    const stat = await fs.promises.stat(resolved);

    if (stat.isDirectory()) {
      return res
        .status(400)
        .json({ error: "Use /download-zip for directories", code: "EISDIR" });
    }

    res.setHeader(
      "Content-Disposition",
      encodeContentDispositionFilename(filename),
    );

    // A mounted WebDAV vault has no local file for sendFile to open, so the
    // body is proxied instead. Range is forwarded so a large attachment costs
    // one ranged read rather than a full download into memory.
    const remote = remoteVaults.backendForPath(resolved);

    if (remote) {
      return pipeRemoteFile(req, res, remote, filename);
    }

    res.sendFile(resolved);
  } catch (e) {
    res.status(e.code === "ENOENT" ? 404 : 500).json(sanitizeError(e));
  }
});

// GET /api/fs/download-zip?path=...&vault=...
router.get("/download-zip", async (req, res) => {
  const resolved = guardPath(req, res);

  if (!resolved) {
    return;
  }

  try {
    const stat = await fs.promises.stat(resolved);

    if (!stat.isDirectory()) {
      return res
        .status(400)
        .json({ error: "Not a directory", code: "ENOTDIR" });
    }

    // Persist buffered writes under the directory so archiver reads current bytes from disk.
    await flushPendingSubtree(resolved);

    const folderName = path.basename(resolved);
    res.setHeader("Content-Type", "application/zip");
    res.setHeader(
      "Content-Disposition",
      encodeContentDispositionFilename(folderName + ".zip"),
    );

    const archive = archiver("zip", { zlib: { level: 5 } });

    archive.on("error", (err) => {
      res.status(500).end();
    });

    archive.pipe(res);
    // Skip symlinked entries so the zip cannot carry a link that escapes the vault on extraction.
    archive.directory(resolved, folderName, (entry) =>
      entry.stats && entry.stats.isSymbolicLink() ? false : entry,
    );
    archive.finalize();
  } catch (e) {
    res.status(e.code === "ENOENT" ? 404 : 500).json(sanitizeError(e));
  }
});

module.exports = router;
module.exports.purgeTrashBin = purgeTrashBin;
