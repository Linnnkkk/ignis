import { afterEach, describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import http from "node:http";
const require = createRequire(import.meta.url);
const express = require("express");
const { setupWebSocket } = require("@ignis/server-core");
const { createLocalHostGuard, hostnameOf } = require("./local-host-guard");

const servers = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
});

const req = (localPort, headers) => ({ socket: { localPort }, headers });

describe("local host guard", () => {
  it("parses host names with ports and IPv6", () => {
    expect(hostnameOf("127.0.0.1:6791")).toBe("127.0.0.1");
    expect(hostnameOf("LOCALHOST:6791")).toBe("localhost");
    expect(hostnameOf("[::1]:6791")).toBe("[::1]");
    expect(hostnameOf("evil.example:6791")).toBe("evil.example");
    expect(hostnameOf(undefined)).toBe("");
  });

  it("allows only loopback Host names on the local listener", () => {
    const guard = createLocalHostGuard({ host: "127.0.0.1", port: "6791" });
    expect(guard.hostAllowed(req(6791, { host: "127.0.0.1:6791" }))).toBe(true);
    expect(guard.hostAllowed(req(6791, { host: "localhost:6791" }))).toBe(true);
    expect(guard.hostAllowed(req(6791, { host: "[::1]:6791" }))).toBe(true);
    expect(guard.hostAllowed(req(6791, { host: "evil.example:6791" }))).toBe(false);
    expect(guard.hostAllowed(req(6791, { host: "127.0.0.1.evil.example" }))).toBe(false);
    expect(guard.hostAllowed(req(6791, {}))).toBe(false);
  });

  it("leaves the LAN and public listeners and non-loopback deployments alone", () => {
    const guard = createLocalHostGuard({ host: "127.0.0.1", port: "6791" });
    expect(guard.hostAllowed(req(41234, { host: "192.168.0.8:41234" }))).toBe(true);
    expect(guard.upgradeAllowed(req(41234, { host: "my.domain", origin: "https://my.domain" }))).toBe(true);
    const docker = createLocalHostGuard({ host: "0.0.0.0", port: "8080" });
    expect(docker.hostAllowed(req(8080, { host: "notes.example.com" }))).toBe(true);
  });

  it("accepts WebSockets only from this service or native clients", () => {
    const guard = createLocalHostGuard({ host: "127.0.0.1", port: 6791 });
    expect(guard.upgradeAllowed(req(6791, { host: "127.0.0.1:6791", origin: "http://127.0.0.1:6791" }))).toBe(true);
    expect(guard.upgradeAllowed(req(6791, { host: "127.0.0.1:6791" }))).toBe(true);
    expect(guard.upgradeAllowed(req(6791, { host: "127.0.0.1:6791", origin: "https://evil.example" }))).toBe(false);
    expect(guard.upgradeAllowed(req(6791, { host: "127.0.0.1:6791", origin: "null" }))).toBe(false);
    expect(guard.upgradeAllowed(req(6791, { host: "127.0.0.1:6791", origin: "http://127.0.0.1:9999" }))).toBe(false);
    expect(guard.upgradeAllowed(req(6791, { host: "evil.example:6791" }))).toBe(false);
  });

  it("blocks rebinding and foreign WebSockets on a real server", async () => {
    const app = express();
    const server = http.createServer(app);
    servers.push(server);
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const port = server.address().port;
    const guard = createLocalHostGuard({ host: "127.0.0.1", port });
    app.use(guard.middleware);
    app.get("/api/vault/list", (_req, res) => res.json([{ id: "T" }]));
    const wss = setupWebSocket(server, { getVaultPath: (id) => (id === "T" ? "/nonexistent-vault" : null), verifyClient: guard.upgradeAllowed });

    const get = (host) => new Promise((resolve) => {
      http.get({ host: "127.0.0.1", port, path: "/api/vault/list", headers: { host } }, (res) => { res.resume(); resolve(res.statusCode); });
    });
    expect(await get(`127.0.0.1:${port}`)).toBe(200);
    expect(await get(`evil.example:${port}`)).toBe(403);

    const connect = (origin) => new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?vault=T`, origin ? { headers: { origin } } : undefined);
      ws.onclose = (e) => resolve(e.code);
      ws.onopen = () => setTimeout(() => { ws.close(1000); }, 150);
      ws.onerror = () => {};
    });
    expect(await connect(`http://127.0.0.1:${port}`)).toBe(1000);
    expect(await connect("https://evil.example")).toBe(4003);
    for (const client of wss.clients) client.terminate();
    wss.close();
  });
});
