// Native service defaults are preferences, never grants or WebDAV credentials.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const remoteRegistry = require("./webdav/registry");
const { isPublicRequest } = require("./public-ingress");

function createServiceVaults(config) {
  const file = path.join(config.dataRoot, "service-vaults.json");
  let state = { activeVault: "", srvDefaultVault: "", aiDefaultVault: "" };
  try {
    if (fs.statSync(file).size <= 65536) {
      const saved = JSON.parse(fs.readFileSync(file, "utf8"));
      for (const key of Object.keys(state)) if (typeof saved[key] === "string") state[key] = saved[key];
    }
  } catch { /* No saved preference: follow the next native activation. */ }
  const exists = (id) => typeof id === "string" && !!id && Object.hasOwn(config.vaults || {}, id) && !!config.getVaultPath(id);
  function resolve(kind, authorized = []) {
    const allowed = (id) => exists(id) && (kind !== "ai" || authorized.includes(id));
    const preferred = state[kind === "ai" ? "aiDefaultVault" : "srvDefaultVault"];
    return allowed(preferred) ? preferred : allowed(state.activeVault) ? state.activeVault : "";
  }
  function status(authorized = []) {
    return {
      availableVaults: Object.keys(config.vaults || {}).map(id => ({ id, remote: !!remoteRegistry.backendForVaultId(id) })),
      ...state,
      srvResolvedVault: resolve("srv"),
      aiResolvedVault: resolve("ai", authorized),
    };
  }
  function update(body, authorized = []) {
    const fail = (message) => { throw Object.assign(new Error(message), { code: "BAD_REQUEST" }); };
    let key;
    if (body.action === "active") key = "activeVault";
    else if (body.action === "set" && ["srv", "ai"].includes(body.kind)) key = `${body.kind}DefaultVault`;
    else fail("Invalid service vault action");
    if (typeof body.vault !== "string" || (body.vault !== "" && !exists(body.vault)) || (key === "activeVault" && !exists(body.vault))) fail("Vault not found");
    if (key === "aiDefaultVault" && body.vault && !authorized.includes(body.vault)) fail("AI default vault is not authorized");
    const next = { ...state, [key]: body.vault };
    fs.mkdirSync(config.dataRoot, { recursive: true, mode: 0o700 });
    const temp = `${file}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(next), { mode: 0o600, flag: "wx" });
    fs.renameSync(temp, file);
    state = next;
    return status(authorized);
  }
  return { resolve, status, update };
}

function setupServiceVaults(app, serviceVaults, getAuthorized = () => []) {
  function localOnly(req, res, next) {
    if (req.headers.origin !== undefined || !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress)) {
      return res.status(403).json({ error: "Native local management only" });
    }
    res.setHeader("Cache-Control", "no-store");
    next();
  }
  app.get("/api/admin/service-vaults", localOnly, (_req, res) => res.json(serviceVaults.status(getAuthorized())));
  app.post("/api/admin/service-vaults", localOnly, (req, res) => {
    try { res.json(serviceVaults.update(req.body || {}, getAuthorized())); }
    catch (error) { res.status(error.code === "BAD_REQUEST" ? 400 : 500).json({ error: error.code === "BAD_REQUEST" ? error.message : "Service vault update failed" }); }
  });
}

function redirectServiceVault(serviceVaults) {
  return (req, res, next) => {
    // Public ingress reaches this app over loopback after visitor authentication.
    const localWebView = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress) && !isPublicRequest(req);
    if (!localWebView && !Object.hasOwn(req.query, "vault")) {
      const vault = serviceVaults.resolve("srv");
      if (vault) {
        const query = new URLSearchParams(req.query);
        query.set("vault", vault);
        res.setHeader("Cache-Control", "no-store");
        return res.redirect(302, `${req.path}?${query}`);
      }
      return res.status(409).json({ error: "No service default vault; activate a vault or select a server default" });
    }
    next();
  };
}
module.exports = { createServiceVaults, setupServiceVaults, redirectServiceVault };
