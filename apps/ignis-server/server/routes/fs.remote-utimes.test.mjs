import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createRequire } from "module";
import http from "http";
import fs from "fs";
import os from "os";
import path from "path";

const require = createRequire(import.meta.url);

// Slow remote: every PUT and PROPPATCH takes DELAY ms, like a phone off the LAN.
const DELAY = 1000;
const files = new Map([["p/data.json", Buffer.from("{}")]]);
const calls = [];
const dav = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const rel = decodeURIComponent(new URL(req.url, "http://x").pathname.replace(/^\/dav\/?/, "").replace(/\/$/, ""));
    calls.push({ m: req.method, rel, at: Date.now() });
    const later = (fn) => setTimeout(fn, DELAY);
    if (req.method === "PROPFIND") {
      if (req.headers.depth === "infinity") return res.writeHead(403).end();
      const entry = (r, isDir, body) => `<D:response><D:href>/dav/${r}${isDir && r ? "/" : ""}</D:href><D:propstat><D:prop>${isDir ? "<D:resourcetype><D:collection/></D:resourcetype>" : `<D:resourcetype/><D:getcontentlength>${body.length}</D:getcontentlength><D:getetag>"e${body.length}"</D:getetag>`}<D:getlastmodified>Mon, 02 Nov 2026 00:00:00 GMT</D:getlastmodified></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
      let list;
      if (rel === "") list = [entry("", true), entry("p", true)];
      else if (rel === "p") list = [entry("p", true), ...[...files].map(([k, v]) => entry(k, false, v))];
      else if (files.has(rel)) list = [entry(rel, false, files.get(rel))];
      else return res.writeHead(404).end();
      return res.writeHead(207, { "Content-Type": "application/xml" }).end(`<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">${list.join("")}</D:multistatus>`);
    }
    if (req.method === "GET") return files.has(rel) ? res.writeHead(200).end(files.get(rel)) : res.writeHead(404).end();
    if (req.method === "PUT") return later(() => { files.set(rel, Buffer.concat(chunks)); res.writeHead(204).end(); });
    if (req.method === "PROPPATCH") return later(() => res.writeHead(207, { "Content-Type": "application/xml" }).end('<?xml version="1.0"?><D:multistatus xmlns:D="DAV:"/>'));
    if (req.method === "MKCOL") return res.writeHead(405).end();
    res.writeHead(405).end();
  });
});

let base;
let server;
let vaultRoot;

beforeAll(async () => {
  await new Promise((r) => dav.listen(0, "127.0.0.1", r));
  vaultRoot = fs.mkdtempSync(path.join(os.tmpdir(), "fs-remote-utimes-"));
  process.env.VAULT_ROOT = vaultRoot;
  process.env.VITREUS_WEBDAV_RUNTIME = JSON.stringify({ vaults: [{ id: "R", url: `http://127.0.0.1:${dav.address().port}/dav/` }] });
  const config = require("../config");
  config.refreshVaults();
  const registry = require("../webdav/registry");
  await registry.backendForVaultId("R").listTree();
  const express = require("express");
  const app = express();
  app.use(express.json());
  app.use("/api/fs", require("./fs"));
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}/api/fs/`;
}, 60000);

afterAll(async () => {
  server?.close();
  dav.closeAllConnections?.();
  dav.close();
  delete process.env.VITREUS_WEBDAV_RUNTIME;
});

const post = (route, body) => fetch(base + route, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ vault: "R", ...body }) });

describe("utimes on a mounted WebDAV vault", () => {
  it("answers without waiting for the remote, then applies in order behind the write", async () => {
    const t0 = Date.now();
    const write = await post("writeFile", { path: "p/data.json", content: '{"a":1}' });
    expect(write.ok).toBe(true);
    const writeMs = Date.now() - t0;
    // No MKCOL for the known parent: one slow PUT only.
    expect(calls.filter((c) => c.m === "MKCOL")).toHaveLength(0);
    expect(writeMs).toBeLessThan(DELAY * 2);

    const t1 = Date.now();
    const res = await post("utimes", { path: "p/data.json", atime: 1700000000000, mtime: 1700000000000 });
    const body = await res.json();
    // Must not wait for the slow PROPPATCH (or the PUT behind it).
    expect(Date.now() - t1).toBeLessThan(DELAY * 0.8);
    expect(body).toMatchObject({ type: "file", size: 7, mtime: 1700000000000 });

    await new Promise((r) => setTimeout(r, DELAY * 3));
    const put = calls.findIndex((c) => c.m === "PUT");
    const patch = calls.findIndex((c) => c.m === "PROPPATCH");
    expect(patch).toBeGreaterThan(put);
    expect(files.get("p/data.json").toString()).toBe('{"a":1}');
  }, 30000);
});
