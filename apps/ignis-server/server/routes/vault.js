const express = require("express");
const fs = require("fs");
const config = require("../config");
const path = require("path");
const bootstrapCache = require("../cache");
const settings = require("../settings");
const treeReconcile = require("../cache/reconcile");
const { withWatcherStopped, closeVaultSockets } = require("../vault/lifecycle");
const { sanitizeError } = require("@ignis/server-core");
const remoteVaults = require("../webdav/registry");

const router = express.Router();

// Vault names become directories under VAULT_ROOT; reject traversal, hidden, and reserved-device names.
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

// skip a refresh shortly after the last refresh
const REFRESH_COOLDOWN_MS = 10 * 1000;

// vaultId -> time of the last manual refresh
const lastRefreshAt = new Map();

// ★ Vitreus: the bin lives next to the vaults and is hidden from the vault list,
// so a vault with its name would vanish and share a folder with deleted notes.
const RESERVED_NAME_ERROR = `「${config.TRASH_BIN_NAME}」是回收站专用的名字，请换一个库名`;

function isValidVaultName(name) {
  if (typeof name !== "string" || name.length === 0 || name.length > 255) {
    return false;
  }

  if (/[/\\:*?"<>|]/.test(name)) {
    return false;
  }

  if (name.startsWith(".")) {
    return false;
  }

  return !WINDOWS_RESERVED.test(name);
}

// Native runtime control: never trust req.ip or forwarded/proxy headers.
router.post("/webdav/disable", async (req, res) => {
  if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress) || req.headers.origin) {
    return res.status(403).json({ error: "Native local management only" });
  }
  res.set("Cache-Control", "no-store");
  const remoteWatcher = require("../webdav/remote-watcher");
  const { watcher } = require("@ignis/server-core");
  const requested = req.query.vault;
  if (requested !== undefined && (typeof requested !== "string" || requested === "")) {
    return res.status(400).json({ error: "Invalid vault" });
  }
  const disabled = remoteVaults.list().map(({ vaultId }) => vaultId)
    .filter((id) => requested === undefined || id === requested);
  const stopping = [];
  // Revoke all paths synchronously before yielding to any watcher shutdown.
  for (const id of disabled) {
    remoteVaults.unmount(id);
    remoteWatcher.stop(id);
    treeReconcile.cancelVault(id);
    bootstrapCache.invalidateVault(id);
    stopping.push(watcher.stopWatching(id));
    closeVaultSockets(id);
  }
  config.refreshVaults();
  await Promise.all(stopping);
  const localVault = Object.keys(config.vaults).find((id) => !remoteVaults.isRemoteVault(id));
  res.json({ ok: true, disabled, localVault: localVault || "" });
});

// POST /api/vault/webdav/visibility {vault, client, visible}
// Client pages report foreground/background so a mounted WebDAV vault stops
// polling while nobody can see it, and re-checks at once when one returns.
router.post("/webdav/visibility", (req, res) => {
  res.set("Cache-Control", "no-store");
  const { vault, client, visible } = req.body || {};
  if (typeof vault !== "string" || typeof client !== "string" || client.length > 64 || typeof visible !== "boolean") {
    return res.status(400).json({ error: "Invalid visibility report" });
  }
  const applied = require("../webdav/remote-watcher").setVisibility(vault, client, visible);
  res.json({ ok: true, applied });
});

// GET /api/vault/list - returns all discovered vaults (re-scans on each call)
router.get("/list", (req, res) => {
  res.set("X-Vitreus-Vault-Windows", "1");
  res.set("Cache-Control", "no-store");
  config.refreshVaults();

  const list = Object.entries(config.vaults).map(([id, vaultPath]) => ({
    id,
    name: id,
    path: vaultPath,
    remote: remoteVaults.isRemoteVault(id),
  }));

  res.json(list);
});

// GET /api/vault/info?vault=<id> - returns info for a specific vault
router.get("/info", async (req, res) => {
  const vaultId = req.query.vault || config.defaultVaultId;
  const vaultPath = config.getVaultPathOrRescan(vaultId);

  if (!vaultPath) {
    return res.status(404).json({ error: "Vault not found", id: vaultId });
  }

  res.json(bootstrapCache.buildVaultInfo(vaultId, vaultPath));
});

// POST /api/vault/refresh { vault } - reconcile the whole vault against disk, including ignored paths
router.post("/refresh", async (req, res) => {
  const vault = req.body?.vault;

  if (!config.getVaultPath(vault)) {
    return res.status(404).json({ error: "Vault not found" });
  }

  if (Date.now() - (lastRefreshAt.get(vault) || 0) < REFRESH_COOLDOWN_MS) {
    return res
      .status(429)
      .json({ error: "Vault was refreshed a moment ago, try again shortly" });
  }

  lastRefreshAt.set(vault, Date.now());

  try {
    const result = await bootstrapCache.reconcileVault(vault, {
      includeIgnored: true,
    });

    if (!result) {
      return res.json({ ok: true, reconciled: false, drifted: false });
    }

    res.json({ ok: true, reconciled: true, drifted: result.drifted });
  } catch (e) {
    res.status(500).json(sanitizeError(e));
  }
});

// POST /api/vault/create { name } - create a new vault in VAULT_ROOT
router.post("/create", async (req, res) => {
  const name = req.body?.name;

  if (!isValidVaultName(name)) {
    return res.status(400).json({ error: "Invalid vault name" });
  }

  if (name === config.TRASH_BIN_NAME) {
    return res.status(400).json({ error: RESERVED_NAME_ERROR });
  }

  const vaultPath = path.join(config.vaultRoot, name);

  try {
    await fs.promises.mkdir(vaultPath, { recursive: false });
    await fs.promises.mkdir(path.join(vaultPath, ".obsidian"), {
      recursive: false,
    });

    config.refreshVaults();
    bootstrapCache.invalidateVault(name);

    res.json({ ok: true, id: name, path: vaultPath });
  } catch (e) {
    if (e.code === "EEXIST") {
      return res.status(409).json({ error: "Vault already exists" });
    }

    res.status(500).json(sanitizeError(e));
  }
});

// POST /api/vault/rename { vault, name } - rename a vault
router.post("/rename", async (req, res) => {
  const vaultId = req.body?.vault;
  const newName = req.body?.name;

  if (!isValidVaultName(newName)) {
    return res.status(400).json({ error: "Invalid vault name" });
  }

  if (newName === config.TRASH_BIN_NAME) {
    return res.status(400).json({ error: RESERVED_NAME_ERROR });
  }

  const vaultPath = config.getVaultPath(vaultId);

  if (!vaultPath) {
    return res.status(404).json({ error: "Vault not found" });
  }

  if (remoteVaults.isRemoteVault(vaultId)) {
    return res.status(501).json({ error: "Renaming WebDAV vaults is not supported" });
  }

  if (
    newName !== vaultId &&
    Object.prototype.hasOwnProperty.call(config.vaults, newName)
  ) {
    return res
      .status(409)
      .json({ error: `A vault with name: ${newName} already exists` });
  }

  const newPath = path.join(config.vaultRoot, newName);

  try {
    await withWatcherStopped(vaultId, vaultPath, () =>
      fs.promises.rename(vaultPath, newPath),
    );

    config.refreshVaults();

    const trustedVaults = settings.get("trustedVaults");

    if (trustedVaults.includes(vaultId)) {
      settings.update({
        trustedVaults: trustedVaults.map((id) =>
          id === vaultId ? newName : id,
        ),
      });
    }

    treeReconcile.cancelVault(vaultId);
    bootstrapCache.invalidateVault(vaultId);
    bootstrapCache.invalidateVault(newName);

    res.json({ ok: true, id: newName, path: newPath });
  } catch (e) {
    if (e.code === "ENOTEMPTY" || e.code === "EEXIST") {
      return res
        .status(409)
        .json({ error: `A vault with name: ${newName} already exists` });
    }

    res.status(500).json(sanitizeError(e));
  }
});

// DELETE /api/vault/remove?vault=<id> - remove a vault from disk
router.delete("/remove", async (req, res) => {
  const vaultId = req.query.vault;
  const vaultPath = config.getVaultPath(vaultId);

  if (!vaultPath) {
    return res.status(404).json({ error: "Vault not found" });
  }

  if (remoteVaults.isRemoteVault(vaultId)) {
    return res.status(501).json({ error: "Removing WebDAV vaults is not supported" });
  }

  try {
    await withWatcherStopped(vaultId, vaultPath, () =>
      fs.promises.rm(vaultPath, { recursive: true, force: true }),
    );

    config.refreshVaults();

    const trustedVaults = settings.get("trustedVaults");

    if (trustedVaults.includes(vaultId)) {
      settings.update({
        trustedVaults: trustedVaults.filter((id) => id !== vaultId),
      });
    }

    treeReconcile.cancelVault(vaultId);
    bootstrapCache.invalidateVault(vaultId);

    res.json({ ok: true });
  } catch (e) {
    res.status(500).json(sanitizeError(e));
  }
});

module.exports = router;
