import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createRequire } from "module";
import http from "http";
import fs from "fs";
import os from "os";
import path from "path";

const require = createRequire(import.meta.url);
const { WebdavBackend } = require("./backend.js");

// Apache-like DAV server: strong ETags, Depth: infinity refused, request log.
function makeDav(initial) {
  const entries = new Map();
  let serial = 0;
  const put = (rel, body, mtime = Date.now()) => {
    entries.set(rel, { body: Buffer.from(body), mtime: Math.floor(mtime / 1000) * 1000, etag: `"e${++serial}-${Buffer.byteLength(body)}"` });
  };
  for (const [rel, spec] of Object.entries(initial)) {
    if (spec === null) entries.set(rel, { dir: true, mtime: 1700000000000 });
    else put(rel, spec, 1700000000000);
  }
  const calls = [];
  const relOf = (url) => decodeURIComponent(new URL(url, "http://x").pathname.replace(/^\/dav\/?/, "").replace(/\/$/, ""));
  const children = (rel) => [...entries.keys()].filter((k) => k !== rel && (rel === "" ? !k.includes("/") : k.startsWith(rel + "/") && !k.slice(rel.length + 1).includes("/")));
  const prop = (rel) => {
    const e = rel === "" ? { dir: true, mtime: 1700000000000 } : entries.get(rel);
    const href = "/dav/" + rel.split("/").filter(Boolean).map(encodeURIComponent).join("/") + (e.dir && rel ? "/" : "");
    const p = e.dir
      ? "<D:resourcetype><D:collection/></D:resourcetype>"
      : `<D:resourcetype/><D:getcontentlength>${e.body.length}</D:getcontentlength><D:getetag>${e.etag.replace(/"/g, "&quot;")}</D:getetag>`;
    return `<D:response><D:href>${href}</D:href><D:propstat><D:prop>${p}<D:getlastmodified>${new Date(e.mtime).toUTCString()}</D:getlastmodified></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
  };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const rel = relOf(req.url);
      calls.push(req.method + " " + rel + (req.headers.depth !== undefined ? " d" + req.headers.depth : ""));
      const e = entries.get(rel);
      if (req.method === "PROPFIND") {
        if (req.headers.depth === "infinity") return res.writeHead(403).end();
        if (rel !== "" && !e) return res.writeHead(404).end();
        const list = [rel, ...(req.headers.depth === "1" && (rel === "" || e.dir) ? children(rel) : [])];
        return res.writeHead(207, { "Content-Type": "application/xml" })
          .end(`<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">${list.map(prop).join("")}</D:multistatus>`);
      }
      if (req.method === "GET") {
        if (!e || e.dir) return res.writeHead(404).end();
        return res.writeHead(200, { ETag: e.etag, "Content-Length": e.body.length, "Last-Modified": new Date(e.mtime).toUTCString() }).end(e.body);
      }
      if (req.method === "PUT") {
        const existed = entries.has(rel);
        put(rel, Buffer.concat(chunks));
        return res.writeHead(existed ? 204 : 201).end();
      }
      if (req.method === "DELETE") {
        if (!e) return res.writeHead(404).end();
        for (const k of [...entries.keys()]) if (k === rel || k.startsWith(rel + "/")) entries.delete(k);
        return res.writeHead(204).end();
      }
      if (req.method === "MKCOL") {
        if (e) return res.writeHead(405).end();
        entries.set(rel, { dir: true, mtime: Date.now() });
        return res.writeHead(201).end();
      }
      if (req.method === "MOVE") {
        const to = relOf(req.headers.destination);
        for (const k of [...entries.keys()]) {
          if (k === rel || k.startsWith(rel + "/")) {
            entries.set(to + k.slice(rel.length), entries.get(k));
            entries.delete(k);
          }
        }
        return res.writeHead(201).end();
      }
      res.writeHead(405).end();
    });
  });
  return {
    entries, calls, put,
    count: (prefix) => calls.filter((c) => c.startsWith(prefix)).length,
    reset: () => { calls.length = 0; },
    listen: () => new Promise((r) => server.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${server.address().port}/dav/`))),
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
  };
}

let dav;
let url;
let cacheDir;
const open = () => new WebdavBackend(url, { cacheDir, timeout: 5000 });

beforeEach(async () => {
  dav = makeDav({ notes: null, "notes/a.md": "alpha", "b.md": "bravo", ".obsidian": null, ".obsidian/app.json": "{}" });
  url = await dav.listen();
  cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "vt-mirror-"));
});

afterEach(async () => {
  await dav.close();
  fs.rmSync(cacheDir, { recursive: true, force: true });
});

describe("local mirror across restarts", () => {
  it("reads each unchanged file from the server only once, even after a restart", async () => {
    const first = open();
    await first.listTree();
    expect(await first.readFile("notes/a.md", "utf8")).toBe("alpha");
    expect(await first.readFile("notes/a.md", "utf8")).toBe("alpha");
    expect(dav.count("GET")).toBe(1);
    await first.mirror.flush();

    dav.reset();
    const second = open();
    expect(second.canServeSnapshot()).toBe(true);
    expect(await second.readFile("notes/a.md", "utf8")).toBe("alpha");
    expect((await second.stat("notes/a.md")).size).toBe(5);
    expect((await second.stat("notes")).isDirectory()).toBe(true);
    expect((await second.stat("")).isDirectory()).toBe(true);
    expect(dav.calls).toEqual([]);
  });

  it("serves a snapshot listing equal to the last crawl", async () => {
    const first = open();
    const live = await first.listTree();
    await first.mirror.flush();
    const snap = open().snapshotListing();
    expect(snap.tree).toEqual(live.tree);
    expect(snap.etags).toEqual(live.etags);
    expect(Object.keys(live.etags).sort()).toEqual([".obsidian/app.json", "b.md", "notes/a.md"]);
  });

  it("refetches a file another device changed once a crawl reports the new ETag", async () => {
    const first = open();
    await first.listTree();
    await first.readFile("b.md", "utf8");
    await first.mirror.flush();

    dav.put("b.md", "bravo edited elsewhere");
    dav.reset();
    const second = open();
    await second.listTree();
    expect(await second.readFile("b.md", "utf8")).toBe("bravo edited elsewhere");
    expect(dav.count("GET b.md")).toBe(1);
    expect(await second.readFile("b.md", "utf8")).toBe("bravo edited elsewhere");
    expect(dav.count("GET b.md")).toBe(1);
  });

  it("refetches when a same-size edit keeps size and second-level mtime but changes the ETag", async () => {
    const first = open();
    await first.listTree();
    await first.readFile("b.md", "utf8");
    await first.mirror.flush();
    const before = dav.entries.get("b.md");
    dav.put("b.md", "BRAVO", before.mtime);
    const second = open();
    await second.listTree();
    expect(await second.readFile("b.md", "utf8")).toBe("BRAVO");
  });

  it("ignores a cached body whose length no longer matches the metadata", async () => {
    const first = open();
    await first.listTree();
    await first.readFile("b.md", "utf8");
    await first.mirror.flush();
    for (const name of fs.readdirSync(path.join(cacheDir, "blobs"))) {
      fs.writeFileSync(path.join(cacheDir, "blobs", name), "trunc");
      fs.writeFileSync(path.join(cacheDir, "blobs", name), "tr");
    }
    dav.reset();
    const second = open();
    expect(await second.readFile("b.md", "utf8")).toBe("bravo");
    expect(dav.count("GET b.md")).toBe(1);
  });
});

describe("writes keep the mirror consistent", () => {
  it("serves the written content locally after a successful PUT", async () => {
    const b = open();
    await b.listTree();
    await b.writeFile("notes/a.md", "alpha v2", "utf8");
    await b.settleRecords();
    dav.reset();
    expect(await b.readFile("notes/a.md", "utf8")).toBe("alpha v2");
    expect((await b.stat("notes/a.md")).size).toBe(8);
    expect(dav.count("GET")).toBe(0);
    expect(dav.count("PROPFIND")).toBe(0);
  });

  it("forgets deleted and moved paths so later lookups ask the server", async () => {
    const b = open();
    await b.listTree();
    await b.unlink("b.md");
    await expect(b.stat("b.md")).rejects.toMatchObject({ code: "ENOENT" });
    await b.rename("notes", "moved");
    await expect(b.stat("notes/a.md")).rejects.toMatchObject({ code: "ENOENT" });
    expect(await b.readFile("moved/a.md", "utf8")).toBe("alpha");
  });
});

describe("round trips on the write path", () => {
  it("answers a write after the PUT, recording the new ETag in the background", async () => {
    const b = open();
    await b.listTree();
    dav.reset();
    await b.writeFile("b.md", "bravo v2", "utf8");
    expect(dav.calls).toEqual(["PUT b.md"]);
    await b.settleRecords();
    expect(dav.count("PROPFIND b.md")).toBe(1);
    dav.reset();
    expect(await b.readFile("b.md", "utf8")).toBe("bravo v2");
    expect(dav.calls).toEqual([]);
  });

  it("creates parents without MKCOL for directories the listing already has", async () => {
    const vfs = require("./vault-fs.js");
    const b = open();
    await b.listTree();
    dav.reset();
    await expect(b.mkdir(".obsidian")).rejects.toMatchObject({ code: "EEXIST" });
    await b.mkdir(".obsidian/plugins");
    await expect(b.mkdir(".obsidian/plugins")).rejects.toMatchObject({ code: "EEXIST" });
    expect(dav.calls).toEqual(["MKCOL .obsidian/plugins"]);
    expect(typeof vfs.promises.mkdir).toBe("function");
  });

  it("does not forget a file's metadata after utimes", async () => {
    const b = open();
    await b.listTree();
    await b.utimes("b.md", 1, 1);
    dav.reset();
    expect((await b.stat("b.md")).size).toBe(5);
    expect(dav.calls).toEqual([]);
  });
});

describe("edits made before reconciliation", () => {
  it("waits for the live crawl, then writes normally when nobody else changed the file", async () => {
    const first = open();
    await first.listTree();
    await first.mirror.flush();
    const second = open();
    let written = false;
    const pending = second.writeFile("b.md", "local edit", "utf8").then(() => { written = true; });
    await new Promise((r) => setTimeout(r, 50));
    expect(written).toBe(false);
    expect(dav.count("PUT")).toBe(0);
    await second.listTree();
    await pending;
    expect(dav.entries.get("b.md").body.toString()).toBe("local edit");
  });

  it("keeps both versions when another device saved the file after the snapshot", async () => {
    const first = open();
    await first.listTree();
    await first.mirror.flush();
    dav.put("b.md", "remote edit");
    const second = open();
    // The stale snapshot body is what this device's editor was showing.
    expect(second.canServeSnapshot()).toBe(true);
    const pending = second.writeFile("b.md", "local edit", "utf8");
    await second.listTree();
    await pending;
    expect(dav.entries.get("b.md").body.toString()).toBe("remote edit");
    const copies = [...dav.entries.keys()].filter((k) => /^b \(冲突副本 .+\)\.md$/.test(k));
    expect(copies).toHaveLength(1);
    expect(dav.entries.get(copies[0]).body.toString()).toBe("local edit");
  });

  it("does not hold writes once the vault has been reconciled", async () => {
    const first = open();
    await first.listTree();
    await first.mirror.flush();
    dav.put("b.md", "remote edit");
    const second = open();
    await second.listTree();
    await second.writeFile("b.md", "edit after refresh", "utf8");
    expect(dav.entries.get("b.md").body.toString()).toBe("edit after refresh");
  });

  it("removes cached bodies for files that disappeared", async () => {
    const first = open();
    await first.listTree();
    await first.readFile("b.md");
    await first.readFile("notes/a.md");
    await first.mirror.flush();
    expect(fs.readdirSync(path.join(cacheDir, "blobs"))).toHaveLength(2);
    dav.entries.delete("b.md");
    await first.listTree();
    await first.mirror.flush();
    expect(fs.readdirSync(path.join(cacheDir, "blobs"))).toHaveLength(1);
  });
});
