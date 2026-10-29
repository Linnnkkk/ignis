import { afterEach, describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const require = createRequire(import.meta.url);
const express = require("express");
const { createServiceVaults, setupServiceVaults, redirectServiceVault } = require("./service-vaults");
const roots = [];
afterEach(() => roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true })));
function setup() {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ignis-service-vaults-"));
  roots.push(dataRoot);
  const vaults = { local: "/local", other: "/other", "远程 库": "/remote" };
  const config = { dataRoot, vaults, getVaultPath: id => Object.hasOwn(vaults, id) ? vaults[id] : null };
  return { dataRoot, config, store: createServiceVaults(config) };
}
describe("service vault defaults", () => {
  it("follows native activation, persists independent choices and never grants access", () => {
    const { dataRoot, config, store } = setup();
    expect(store.status().srvResolvedVault).toBe("");
    store.update({ action: "active", vault: "local" });
    expect(store.status(["local"]).aiResolvedVault).toBe("local");
    store.update({ action: "set", kind: "srv", vault: "远程 库" });
    expect(() => store.update({ action: "set", kind: "ai", vault: "other" }, ["local"])).toThrow(/not authorized/);
    store.update({ action: "set", kind: "ai", vault: "other" }, ["local", "other"]);
    expect(createServiceVaults(config).status(["local", "other"])).toMatchObject({ activeVault: "local", srvDefaultVault: "远程 库", aiDefaultVault: "other", srvResolvedVault: "远程 库", aiResolvedVault: "other" });
    expect(JSON.parse(fs.readFileSync(path.join(dataRoot, "service-vaults.json"), "utf8"))).toEqual({ activeVault: "local", srvDefaultVault: "远程 库", aiDefaultVault: "other" });
    expect(fs.existsSync(path.join(dataRoot, "ai-lan", "access.json"))).toBe(false);
    store.update({ action: "set", kind: "srv", vault: "" });
    expect(store.resolve("srv")).toBe("local");
  });
  it("selects mounted WebDAV vaults without copying credentials into preferences", () => {
    const { dataRoot } = setup();
    const registry = require('./webdav/registry');
    const vaultRoot = path.join(dataRoot, 'vaults');
    fs.mkdirSync(vaultRoot);
    fs.writeFileSync(path.join(dataRoot, 'remote-vaults.json'), JSON.stringify({ vaults: [{ id: 'remote', url: 'https://example.invalid/dav/', username: 'fixture-user', password: 'fixture-password' }] }));
    registry.load({ dataRoot, vaultRoot });
    try {
      const config = { dataRoot, vaults: { remote: registry.list()[0].dir }, getVaultPath: () => registry.list()[0]?.dir };
      const store = createServiceVaults(config);
      store.update({ action: 'active', vault: 'remote' });
      store.update({ action: 'set', kind: 'ai', vault: 'remote' }, ['remote']);
      expect(store.status(['remote'])).toMatchObject({ availableVaults: [{ id: 'remote', remote: true }], srvResolvedVault: 'remote', aiResolvedVault: 'remote' });
      expect(fs.readFileSync(path.join(dataRoot, 'service-vaults.json'), 'utf8')).not.toMatch(/fixture-user|fixture-password|https:/);
    } finally { registry.unmount('remote'); }
  });

  it("retains missing preferences explicitly but only resolves existing authorized targets", () => {
    const { config, store } = setup();
    store.update({ action: "active", vault: "local" });
    store.update({ action: "set", kind: "srv", vault: "other" });
    store.update({ action: "set", kind: "ai", vault: "other" }, ["other"]);
    delete config.vaults.other;
    expect(store.status(["local"])).toMatchObject({ srvDefaultVault: "other", aiDefaultVault: "other", srvResolvedVault: "local", aiResolvedVault: "local" });
    expect(store.resolve("ai", ["远程 库"])).toBe("");
    delete config.vaults.local;
    expect(store.resolve("srv")).toBe("");
    expect(() => store.update({ action: "set", kind: "srv", vault: "missing" })).toThrow();
    expect(() => store.update({ action: "active", vault: "" })).toThrow();
  });
  it("uses only socket loopback and rejects even empty Origin on GET and POST", async () => {
    const { store } = setup();
    const app = express();
    app.set("trust proxy", true);
    app.use(express.json());
    setupServiceVaults(app, store, () => ["local"]);
    const server = app.listen(0, "127.0.0.1");
    await new Promise(resolve => server.once("listening", resolve));
    const base = `http://127.0.0.1:${server.address().port}/api/admin/service-vaults`;
    try {
      for (const method of ["GET", "POST"]) {
        for (const Origin of ["http://localhost", ""]) expect((await fetch(base, { method, headers: { Origin } })).status).toBe(403);
      }
      const response = await fetch(base);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(Object.keys(await response.json()).sort()).toEqual(["activeVault", "aiDefaultVault", "aiResolvedVault", "availableVaults", "srvDefaultVault", "srvResolvedVault"]);
      const set = body => fetch(base, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      expect((await set({ action: "active", vault: "local" })).status).toBe(200);
      expect((await set({ action: "set", kind: "ai", vault: "other" })).status).toBe(400);
      expect((await set({ action: "set", kind: "srv", vault: "other" })).status).toBe(200);
    } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    let status;
    const handler = app._router.stack.find(layer => layer.route?.path === "/api/admin/service-vaults").route.stack[0].handle;
    handler({ socket: { remoteAddress: "192.168.1.2" }, headers: {}, ip: "127.0.0.1" }, { status(code) { status = code; return this; }, json() {} }, () => { throw Error("must reject"); });
    expect(status).toBe(403);
  });
  it("redirects LAN roots before browser last-vault, preserving explicit vaults and all vault access", () => {
    const { store } = setup();
    store.update({ action: "active", vault: "local" });
    store.update({ action: "set", kind: "srv", vault: "远程 库" });
    const redirect = redirectServiceVault(store);
    function invoke(query, address = "192.168.1.2") {
      let location = null, next = false, errorStatus = null;
      redirect({ socket: { remoteAddress: address }, path: "/", query, headers: { cookie: "last-vault=other" } }, { setHeader() {}, status(code) { errorStatus = code; return this; }, json() {}, redirect(code, url) { expect(code).toBe(302); location = url; } }, () => { next = true; });
      return { location, next, ...(errorStatus ? { errorStatus } : {}) };
    }
    expect(invoke({})).toEqual({ location: "/?vault=%E8%BF%9C%E7%A8%8B+%E5%BA%93", next: false });
    expect(invoke({ vault: "other" }).next).toBe(true);
    expect(invoke({}, "127.0.0.1").next).toBe(true);
    expect(store.status().availableVaults.map(v => v.id)).toEqual(["local", "other", "远程 库"]);
    const empty = redirectServiceVault(setup().store);
    let errorStatus;
    empty({ socket: { remoteAddress: "192.168.1.2" }, query: {} }, { status(code) { errorStatus = code; return this; }, json() {} }, () => { throw Error("must not restore stale client vault"); });
    expect(errorStatus).toBe(409);
  });
});
