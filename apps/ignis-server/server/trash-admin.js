"use strict";

// Vitreus 回收站 management for the native app shell: list, restore, delete
// forever, empty. Deleted notes live at <vaultRoot>/<bin>/<vault>/<YYYY-MM-DD>/<path>
// (see routes/fs.js /trash). Only the native ArkTS layer may call this: browsers,
// plugins, the LAN listener and the public tunnel are all refused.

const fs = require("fs");
const path = require("path");
const { isPublicRequest } = require("./public-ingress");

const KEEP_DAYS = 30;
const MAX_ITEMS = 2000;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const LOOPBACK = ["127.0.0.1", "::1", "::ffff:127.0.0.1"];

class TrashError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function isNativeRequest(req) {
  if (!LOOPBACK.includes(req.socket.remoteAddress) || isPublicRequest(req)) return false;
  // WebView fetches always carry Origin or Sec-Fetch-*; the native HTTP client sends neither.
  if (req.headers.origin !== undefined) return false;
  return !Object.keys(req.headers).some((name) => name.toLowerCase().startsWith("sec-fetch-"));
}

function plainName(name) {
  return typeof name === "string" && name !== "" && !name.startsWith(".") &&
    !/[\\/\x00-\x1f\x7f]/.test(name);
}

function relParts(rel) {
  if (typeof rel !== "string" || rel === "" || rel.length > 4096 || /[\\\x00]/.test(rel)) {
    throw new TrashError("BAD_REQUEST", "Invalid path");
  }
  const parts = rel.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) {
    throw new TrashError("BAD_REQUEST", "Invalid path");
  }
  return parts;
}

function within(parent, child) {
  const rel = path.relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function expiresIn(day, now) {
  const [y, m, d] = day.split("-").map(Number);
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const left = KEEP_DAYS - Math.round((today - new Date(y, m - 1, d)) / 86400000);
  return Math.max(0, left);
}

async function lstatOrNull(target) {
  try {
    return await fs.promises.lstat(target);
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}

async function freeName(target) {
  const ext = path.extname(target);
  const stem = target.slice(0, target.length - ext.length);
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? target : `${stem} (恢复${n === 2 ? "" : ` ${n - 1}`})${ext}`;
    if (!(await lstatOrNull(candidate))) return candidate;
  }
}

function createTrashAdmin(config, now = () => new Date()) {
  const bin = () => path.join(config.vaultRoot, config.TRASH_BIN_NAME);

  async function realBin() {
    try {
      const stat = await fs.promises.lstat(bin());
      if (!stat.isDirectory()) return null;
      return await fs.promises.realpath(bin());
    } catch (e) {
      if (e.code === "ENOENT") return null;
      throw e;
    }
  }

  // Resolves an item inside the bin without following any link out of it.
  async function locate(body) {
    const { vault, day } = body;
    if (!plainName(vault) || typeof day !== "string" || !DAY_RE.test(day)) {
      throw new TrashError("BAD_REQUEST", "Invalid item");
    }
    const parts = relParts(body.path);
    const root = await realBin();
    if (!root) throw new TrashError("NOT_FOUND", "Item not found");
    const dayDir = path.join(root, vault, day);
    const item = path.join(dayDir, ...parts);
    const parent = await fs.promises.realpath(path.dirname(item)).catch(() => null);
    if (!parent || (parent !== dayDir && !within(dayDir, parent)) || !within(root, parent)) {
      throw new TrashError("NOT_FOUND", "Item not found");
    }
    const stat = await lstatOrNull(item);
    if (!stat) throw new TrashError("NOT_FOUND", "Item not found");
    return { root, dayDir, item, parts, vault, stat };
  }

  // Removes now-empty folders from the item up to the bin itself.
  async function prune(dir, root) {
    while (dir !== root && within(root, dir)) {
      try {
        await fs.promises.rmdir(dir);
      } catch {
        return;
      }
      dir = path.dirname(dir);
    }
  }

  async function list() {
    const root = await realBin();
    const items = [];
    let truncated = false;
    if (!root) return { keepDays: KEEP_DAYS, items, truncated };
    const today = now();

    async function walk(vault, day, dir, prefix) {
      const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
      if (entries.length === 0 && prefix !== "") {
        push(vault, day, prefix, true, null);
      }
      for (const entry of entries) {
        if (items.length >= MAX_ITEMS) {
          truncated = true;
          return;
        }
        const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(vault, day, full, rel);
        } else {
          push(vault, day, rel, false, await lstatOrNull(full));
        }
      }
    }

    function push(vault, day, rel, isDir, stat) {
      items.push({
        vault,
        day,
        path: rel,
        name: rel.slice(rel.lastIndexOf("/") + 1),
        dir: isDir,
        size: stat ? stat.size : 0,
        expiresInDays: expiresIn(day, today),
      });
    }

    const vaults = await fs.promises.readdir(root, { withFileTypes: true }).catch(() => []);
    for (const vault of vaults) {
      if (!vault.isDirectory() || !plainName(vault.name)) continue;
      const days = await fs.promises.readdir(path.join(root, vault.name), { withFileTypes: true }).catch(() => []);
      for (const day of days) {
        if (!day.isDirectory() || !DAY_RE.test(day.name)) continue;
        await walk(vault.name, day.name, path.join(root, vault.name, day.name), "");
        if (truncated) break;
      }
      if (truncated) break;
    }
    items.sort((a, b) => (a.day === b.day ? a.path.localeCompare(b.path) : a.day < b.day ? 1 : -1));
    return { keepDays: KEEP_DAYS, items, truncated };
  }

  async function restore(body) {
    const found = await locate(body);
    const vaultDir = path.join(config.vaultRoot, found.vault);
    const vaultStat = await lstatOrNull(vaultDir);
    if (!vaultStat || !vaultStat.isDirectory()) {
      throw new TrashError("VAULT_GONE", "The original vault no longer exists");
    }
    const realVault = await fs.promises.realpath(vaultDir);
    const parentDir = path.join(realVault, ...found.parts.slice(0, -1));
    await fs.promises.mkdir(parentDir, { recursive: true });
    const realParent = await fs.promises.realpath(parentDir);
    if (realParent !== realVault && !within(realVault, realParent)) {
      throw new TrashError("BAD_REQUEST", "Invalid path");
    }
    const target = await freeName(path.join(realParent, found.parts[found.parts.length - 1]));
    await fs.promises.rename(found.item, target);
    await prune(path.dirname(found.item), found.root);
    return { ok: true, vault: found.vault, path: path.relative(realVault, target).split(path.sep).join("/") };
  }

  async function remove(body) {
    const found = await locate(body);
    await fs.promises.rm(found.item, { recursive: true, force: true });
    await prune(path.dirname(found.item), found.root);
    return { ok: true };
  }

  async function empty() {
    const root = await realBin();
    if (root) {
      for (const name of await fs.promises.readdir(root)) {
        await fs.promises.rm(path.join(root, name), { recursive: true, force: true });
      }
    }
    return { ok: true };
  }

  return { list, restore, remove, empty };
}

function setupTrashAdmin(app, config) {
  const admin = createTrashAdmin(config);
  app.post("/api/admin/trash", (req, res) => {
    if (!isNativeRequest(req)) {
      return res.status(403).json({ error: "Native local management only" });
    }
    res.setHeader("Cache-Control", "no-store");
    const body = req.body || {};
    const actions = { list: admin.list, restore: admin.restore, delete: admin.remove, empty: admin.empty };
    const run = Object.hasOwn(actions, body.action) ? actions[body.action] : null;
    if (!run) return res.status(400).json({ error: "Unknown action", code: "BAD_REQUEST" });
    run(body).then(
      (result) => res.json(result),
      (e) => {
        const status = { BAD_REQUEST: 400, NOT_FOUND: 404, VAULT_GONE: 409 }[e.code] || 500;
        res.status(status).json({ error: status === 500 ? "Trash operation failed" : e.message, code: e.code || "INTERNAL" });
      },
    );
  });
  return admin;
}

module.exports = { createTrashAdmin, setupTrashAdmin, isNativeRequest };
