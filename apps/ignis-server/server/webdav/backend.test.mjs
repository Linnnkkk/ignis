import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createRequire } from "module";
import http from "http";

const require = createRequire(import.meta.url);
const { WebdavBackend } = require("./backend.js");

describe("stat only accepts the requested successful resource", () => {
  it("does not substitute a parent's entry for a missing requested file", async () => {
    const backend = new WebdavBackend("http://example.invalid/dav/");
    backend.propfind = async () => [{ href: "/dav/", isDir: true, size: 0, mtime: 1 }];
    await expect(backend.stat("missing.md")).rejects.toMatchObject({ code: "ENOENT" });
  });
});

// In-memory WebDAV server covering the operations the adapter performs.
function makeServer(files) {
  // files: { "rel": { dir: true } | { body: Buffer, mtime: number } }
  const entries = new Map(Object.entries(files));
  const calls = [];

  const childrenOf = (rel) => {
    const prefix = rel === "" ? "" : rel + "/";
    const out = [];

    for (const key of entries.keys()) {
      if (!key.startsWith(prefix) || key === rel) {
        continue;
      }

      const rest = key.slice(prefix.length);

      if (rest === "" || rest.includes("/")) {
        continue;
      }

      out.push(key);
    }

    return out;
  };

  const respondPropfind = (res, rel, depth) => {
    const targets = [rel];

    if (depth === "1") {
      targets.push(...childrenOf(rel));
    } else if (depth === "infinity") {
      for (const key of entries.keys()) {
        if (key !== rel && (rel === "" || key.startsWith(rel + "/"))) {
          targets.push(key);
        }
      }
    }

    const body =
      '<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">' +
      targets
        .map((target) => {
          const spec = entries.get(target);
          const isDir = Boolean(spec && spec.dir);
          const href = "/dav/" + (target === "" ? "" : target.split("/").map(encodeURIComponent).join("/"));
          const props = isDir
            ? "<D:resourcetype><D:collection/></D:resourcetype>" +
              "<D:getlastmodified>" + new Date(spec.mtime || 0).toUTCString() + "</D:getlastmodified>"
            : "<D:resourcetype/>" +
              "<D:getcontentlength>" + spec.body.length + "</D:getcontentlength>" +
              "<D:getlastmodified>" + new Date(spec.mtime || 0).toUTCString() + "</D:getlastmodified>";

          return (
            "<D:response><D:href>" + href + "</D:href>" +
            "<D:propstat><D:prop>" + props + "</D:prop>" +
            "<D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>"
          );
        })
        .join("") +
      "</D:multistatus>";

    res.writeHead(207, { "Content-Type": "application/xml" }).end(body);
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    let rel = decodeURIComponent(url.pathname).slice("/dav".length).replace(/^\/+/, "").replace(/\/+$/, "");

    calls.push({ method: req.method, rel, range: req.headers.range });

    const spec = entries.get(rel);
    const isRoot = rel === "";

    if (req.method === "PROPFIND") {
      if (!spec && !isRoot) {
        // A valid DAV server can report resource failure inside HTTP 207.
        res.writeHead(207, { "Content-Type": "application/xml" }).end(
          `<D:multistatus xmlns:D="DAV:"><D:response><D:href>/dav/${rel}</D:href><D:status>HTTP/1.1 404 Not Found</D:status></D:response></D:multistatus>`,
        );
        return;
      }

      // Root may be absent from the fixture map but still be a collection.
      if (isRoot && !spec) {
        entries.set("", { dir: true, mtime: 0 });
      }

      respondPropfind(res, rel, req.headers.depth || "0");
      return;
    }

    if (req.method === "GET") {
      if (!spec || spec.dir) {
        res.writeHead(404).end();
        return;
      }

      const body = spec.body;
      const range = req.headers.range;

      if (range) {
        const m = /^bytes=(\d+)-(\d*)$/.exec(range);

        if (m) {
          const start = Number(m[1]);
          const end = m[2] === "" ? body.length - 1 : Number(m[2]);
          const slice = body.subarray(start, end + 1);

          res
            .writeHead(206, {
              "Content-Range": `bytes ${start}-${end}/${body.length}`,
              "Content-Length": slice.length,
            })
            .end(slice);
          return;
        }
      }

      res.writeHead(200, { "Content-Length": body.length }).end(body);
      return;
    }

    res.writeHead(405).end();
  });

  return { server, calls, entries };
}

let handle;
let backend;
let base;

beforeAll(async () => {
  handle = makeServer({
    "笔记/想法.md": { body: Buffer.from("hello 世界", "utf8"), mtime: 1700000000000 },
    "笔记/空.md": { body: Buffer.alloc(0), mtime: 1700000100000 },
    "笔记/深层/子目录/a.md": { body: Buffer.from("a", "utf8"), mtime: 1700000200000 },
    "图 片/pic.png": { body: Buffer.alloc(2048, 7), mtime: 1700000300000 },
    "笔记": { dir: true, mtime: 1700000400000 },
    "笔记/深层": { dir: true, mtime: 1700000500000 },
    "笔记/深层/子目录": { dir: true, mtime: 1700000600000 },
    "图 片": { dir: true, mtime: 1700000700000 },
  });

  await new Promise((resolve) => handle.server.listen(0, "127.0.0.1", resolve));
  base = "http://127.0.0.1:" + handle.server.address().port + "/dav/";
  backend = new WebdavBackend(base, {});
});

afterAll(() => {
  handle.server.close();
});

describe("WebdavBackend path handling", () => {
  it("encodes every path segment, including spaces and CJK", () => {
    expect(backend.urlFor("笔记/想法.md")).toBe(
      base + "%E7%AC%94%E8%AE%B0/%E6%83%B3%E6%B3%95.md",
    );
    expect(backend.urlFor("图 片/pic.png")).toBe(base + "%E5%9B%BE%20%E7%89%87/pic.png");
    expect(backend.urlFor("")).toBe(base);
    expect(backend.urlFor("/a/b/")).toBe(base + "a/b");
  });
});

describe("WebdavBackend reads", () => {
  it("stats a file with size and mtime", async () => {
    const stats = await backend.stat("笔记/想法.md");

    expect(stats.isFile()).toBe(true);
    expect(stats.isDirectory()).toBe(false);
    expect(stats.size).toBe(Buffer.byteLength("hello 世界"));
    expect(stats.mtimeMs).toBe(1700000000000);
  });

  it("stats a directory", async () => {
    const stats = await backend.stat("笔记");

    expect(stats.isDirectory()).toBe(true);
    expect(stats.isFile()).toBe(false);
  });

  it("maps a missing path to ENOENT", async () => {
    await expect(backend.stat("缺失.md")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("lists only direct children", async () => {
    const list = await backend.readdir("笔记");
    const names = list.map((e) => e.name).sort();

    expect(names).toEqual(["想法.md", "深层", "空.md"]);
    expect(list.find((e) => e.name === "深层").isDirectory()).toBe(true);
    expect(list.find((e) => e.name === "想法.md").isFile()).toBe(true);
  });

  it("reads utf8 and binary content", async () => {
    await expect(backend.readFile("笔记/想法.md", "utf8")).resolves.toBe("hello 世界");
    await expect(backend.readFile("图 片/pic.png")).resolves.toHaveLength(2048);
  });

  it("reads a zero-byte file without treating it as missing", async () => {
    const body = await backend.readFile("笔记/空.md");

    expect(body).toHaveLength(0);
  });

  it("access resolves for existing paths and rejects for missing ones", async () => {
    await expect(backend.access("笔记/想法.md")).resolves.toBeUndefined();
    await expect(backend.access("缺失.md")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses to delete a nonempty collection", async () => {
    handle.calls.length = 0;
    await expect(backend.rmdir("笔记")).rejects.toMatchObject({ code: "ENOTEMPTY" });
    expect(handle.calls.some((call) => call.method === "DELETE")).toBe(false);
  });

  it("preserves network errors from access", async () => {
    const offline = new WebdavBackend("http://127.0.0.1:1/dav/");
    await expect(offline.access("anything")).rejects.not.toMatchObject({ code: "ENOENT" });
  });
});

describe("WebdavBackend conditional AI writes", () => {
  async function withDav(test) {
    let body = 'original';
    let etag = '"version-1"';
    const calls = [];
    const server = http.createServer(async (req, res) => {
      calls.push({ method: req.method, headers: req.headers });
      if (req.method === 'GET') {
        res.writeHead(200, etag ? { ETag: etag } : {}).end(body);
        return;
      }
      if (req.method === 'PUT') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        if (req.headers['if-none-match'] === '*' || req.headers['if-match'] !== etag) {
          res.writeHead(412).end();
          return;
        }
        body = Buffer.concat(chunks).toString('utf8');
        etag = '"version-2"';
        res.writeHead(204).end();
        return;
      }
      res.writeHead(405).end();
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const dav = new WebdavBackend(`http://127.0.0.1:${server.address().port}/dav/`);
    try { await test({ dav, calls, setTag: value => { etag = value; } }); }
    finally { await new Promise(resolve => server.close(resolve)); }
  }
  it('returns body and ETag from one bounded GET, then sends If-Match', async () => {
    await withDav(async ({ dav, calls }) => {
      expect(await dav.readVersioned('a.md')).toEqual({ content: 'original', etag: '"version-1"' });
      await dav.conditionalWrite('a.md', 'updated', { etag: '"version-1"' });
      expect(calls[1].headers['if-match']).toBe('"version-1"');
      expect(await dav.readVersioned('a.md')).toEqual({ content: 'updated', etag: '"version-2"' });
      await expect(dav.conditionalWrite('a.md', 'stale', { etag: '"version-1"' })).rejects.toMatchObject({ code: 'EPRECONDITION' });
    });
  });
  it('sends If-None-Match for creation and reports existing target conflicts', async () => {
    await withDav(async ({ dav, calls }) => {
      await expect(dav.conditionalWrite('a.md', 'new', { create: true })).rejects.toMatchObject({ code: 'EPRECONDITION' });
      expect(calls[0].headers['if-none-match']).toBe('*');
      expect(calls[0].headers['if-match']).toBeUndefined();
    });
  });
  it('reads missing/weak tags but rejects unsafe writes before making a request', async () => {
    await withDav(async ({ dav, calls, setTag }) => {
      setTag(null);
      expect((await dav.readVersioned('a.md')).etag).toBeNull();
      setTag('W/"weak"');
      expect((await dav.readVersioned('a.md')).etag).toBe('W/"weak"');
      for (const etag of [undefined, 'W/"weak"', '*', '"bad\r\ntag"']) {
        await expect(dav.conditionalWrite('a.md', 'unsafe', { etag })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
      }
      expect(calls).toHaveLength(2);
    });
  });
  it('bounds the actual downloaded bytes', async () => {
    await withDav(async ({ dav }) => {
      await expect(dav.readVersioned('a.md', { maxBytes: 2 })).rejects.toThrow();
    });
  });
});

// Hold GET responses explicitly so concurrency assertions do not depend on timing.
async function withPendingDav(test) {
  const gets = [];
  const mutations = [];
  const waiters = [];
  const notify = () => {
    for (const waiter of [...waiters]) {
      if (waiter.ready()) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve();
      }
    }
  };
  const waitFor = (ready) => ready() ? Promise.resolve() : new Promise(resolve => {
    waiters.push({ ready, resolve });
  });
  const server = http.createServer(async (req, res) => {
    const rel = decodeURIComponent(new URL(req.url, "http://localhost").pathname).slice(5);
    if (req.method === "GET") {
      gets.push({ rel, res, req });
    } else if (req.method === "PROPFIND") {
      res.writeHead(207).end(`<d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/${rel}</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`);
    } else {
      for await (const chunk of req) { /* drain mutation bodies */ }
      mutations.push({ method: req.method, rel, res });
    }
    notify();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}/dav/`;
  const dav = new WebdavBackend(base);
  const finish = (index, body = "body", status = 200) => gets[index].res.writeHead(status).end(body);
  try { await test({ dav, base, gets, mutations, waitFor, finish }); }
  finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

describe("WebdavBackend readFile in-flight sharing", () => {
  it("shares normalized paths across encodings, isolates buffers, and never caches completed bodies", async () => {
    await withPendingDav(async ({ dav, gets, waitFor, finish }) => {
      const reads = [dav.readFile("笔记/a.md"), dav.readFile("/笔记/a.md/"),
        dav.readFile("笔记/a.md", "utf8"), dav.readFile("笔记/a.md", "utf-8")];
      await waitFor(() => gets.length === 1);
      finish(0, "hello 世界");
      const [first, second, utf8, alias] = await Promise.all(reads);
      expect(gets).toHaveLength(1);
      expect(Buffer.isBuffer(first)).toBe(true);
      expect(first.equals(second)).toBe(true);
      first.fill(0);
      expect(second.toString()).toBe("hello 世界");
      expect(utf8).toBe("hello 世界");
      expect(alias).toBe(utf8);
      const fresh = dav.readFile("笔记/a.md");
      await waitFor(() => gets.length === 2);
      finish(1, "updated");
      expect((await fresh).toString()).toBe("updated");
      expect(dav._readFiles.size).toBe(0);
    });
  });

  it("preserves partial binary responses and existing non-UTF8 encoding behavior", async () => {
    await withPendingDav(async ({ dav, gets, waitFor, finish }) => {
      const binary = Buffer.from([0, 255, 128, 65]);
      const reads = [dav.readFile("a"), dav.readFile("a", "binary")];
      await waitFor(() => gets.length === 1);
      finish(0, binary, 206);
      for (const body of await Promise.all(reads)) {
        expect(Buffer.isBuffer(body)).toBe(true);
        expect(body).toEqual(binary);
      }
    });
  });

  it("keeps different paths and backend instances independent, including empty bodies", async () => {
    await withPendingDav(async ({ dav, base, gets, waitFor, finish }) => {
      const other = new WebdavBackend(base);
      const reads = [dav.readFile("a"), dav.readFile("b"), other.readFile("a")];
      await waitFor(() => gets.length === 3);
      gets.forEach((_, index) => finish(index, ""));
      for (const body of await Promise.all(reads)) expect(body).toEqual(Buffer.alloc(0));
    });
  });

  it.each([[404, "ENOENT"], [401, "EACCES"], [403, "EACCES"], [500, "EIO"]])(
    "shares HTTP %s failures and retries after rejection", async (status, code) => {
      await withPendingDav(async ({ dav, gets, waitFor, finish }) => {
        const reads = Promise.allSettled([dav.readFile("a"), dav.readFile("a", "utf8")]);
        await waitFor(() => gets.length === 1);
        finish(0, "error", status);
        const results = await reads;
        for (const result of results) expect(result).toMatchObject({ status: "rejected", reason: { code, status } });
        const retry = dav.readFile("a", "utf8");
        await waitFor(() => gets.length === 2);
        finish(1, "recovered");
        expect(await retry).toBe("recovered");
      });
    },
  );

  it("shares transport errors without leaving rejected promises cached", async () => {
    await withPendingDav(async ({ dav, gets, waitFor, finish }) => {
      const reads = Promise.allSettled([dav.readFile("a"), dav.readFile("a")]);
      await waitFor(() => gets.length === 1);
      gets[0].req.socket.destroy();
      for (const result of await reads) expect(result.status).toBe("rejected");
      const retry = dav.readFile("a");
      await waitFor(() => gets.length === 2);
      finish(1);
      await retry;
    });
  });

  const mutationCases = [
    ["writeFile", dav => dav.writeFile("dir", "new"), ["dir"]],
    ["conditionalWrite", dav => dav.conditionalWrite("dir", "new", { etag: '"v1"' }), ["dir"]],
    ["rename", dav => dav.rename("dir", "target"), ["dir/a", "target/a"]],
    ["copyFile", dav => dav.copyFile("source", "dir"), ["dir/a"]],
    ["mkdir", dav => dav.mkdir("dir"), ["dir/a"]],
    ["unlink", dav => dav.unlink("dir"), ["dir/a"]],
    ["rmdir", dav => dav.rmdir("dir"), ["dir/a"]],
    ["recursive rm", dav => dav.rm("dir", { recursive: true }), ["dir/a"]],
    ["rm", dav => dav.rm("dir"), ["dir/a"]],
    ["utimes", dav => dav.utimes("dir", 0, 0), ["dir"]],
  ];
  it.each(mutationCases)("%s detaches relevant reads before mutation completion", async (_name, mutate, paths) => {
    await withPendingDav(async ({ dav, gets, mutations, waitFor, finish }) => {
      const old = paths.map(path => dav.readFile(path, "utf8"));
      const sibling = dav.readFile("directory/a", "utf8");
      await waitFor(() => gets.length === paths.length + 1);
      const mutation = mutate(dav);
      await waitFor(() => mutations.length === 1);
      const fresh = paths.map(path => dav.readFile(path, "utf8"));
      const sameSibling = dav.readFile("directory/a", "utf8");
      await waitFor(() => gets.length === paths.length * 2 + 1);
      // Finish detached GETs while their replacements are still pending.
      paths.forEach((_, index) => finish(index, "old"));
      expect(await Promise.all(old)).toEqual(paths.map(() => "old"));
      const joined = paths.map(path => dav.readFile(path, "utf8"));
      mutations[0].res.writeHead(204).end();
      await mutation;
      paths.forEach((_, index) => finish(paths.length + 1 + index, "new"));
      finish(paths.length, "sibling");
      expect(await Promise.all(fresh)).toEqual(paths.map(() => "new"));
      expect(await Promise.all(joined)).toEqual(paths.map(() => "new"));
      expect(await sibling).toBe("sibling");
      expect(await sameSibling).toBe("sibling");
      expect(gets).toHaveLength(paths.length * 2 + 1);
    });
  });

  it("root mutations detach all pending descendants", async () => {
    await withPendingDav(async ({ dav, gets, mutations, waitFor, finish }) => {
      const old = [dav.readFile("a"), dav.readFile("dir/b")];
      await waitFor(() => gets.length === 2);
      const mutation = dav.rm("", { recursive: true });
      await waitFor(() => mutations.length === 1);
      const fresh = [dav.readFile("a"), dav.readFile("dir/b")];
      await waitFor(() => gets.length === 4);
      mutations[0].res.writeHead(204).end();
      gets.forEach((_, index) => finish(index));
      await Promise.all([...old, ...fresh, mutation]);
    });
  });

  it("appendFile detaches before its read-modify-write and again before PUT", async () => {
    await withPendingDav(async ({ dav, gets, mutations, waitFor, finish }) => {
      const old = dav.readFile("a", "utf8");
      await waitFor(() => gets.length === 1);
      const append = dav.appendFile("a", "+");
      await waitFor(() => gets.length === 2);
      finish(1, "current");
      await waitFor(() => mutations.length === 1);
      const fresh = dav.readFile("a", "utf8");
      await waitFor(() => gets.length === 3);
      finish(0, "old");
      finish(2, "current+");
      mutations[0].res.writeHead(204).end();
      await append;
      expect(await old).toBe("old");
      expect(await fresh).toBe("current+");
    });
  });

  it("a failed mutation still detaches old reads", async () => {
    await withPendingDav(async ({ dav, gets, mutations, waitFor, finish }) => {
      const old = dav.readFile("a");
      await waitFor(() => gets.length === 1);
      const mutation = dav.writeFile("a", "new");
      const rejected = expect(mutation).rejects.toMatchObject({ code: "EIO" });
      await waitFor(() => mutations.length === 1);
      mutations[0].res.writeHead(500).end();
      await rejected;
      const fresh = dav.readFile("a");
      await waitFor(() => gets.length === 2);
      finish(0);
      finish(1);
      await Promise.all([old, fresh]);
    });
  });
});

describe("WebdavBackend streaming", () => {
  it("forwards Range and returns 206 with the requested slice", async () => {
    const { status, headers, stream } = await backend.openReadStream("图 片/pic.png", {
      start: 100,
      end: 199,
    });

    expect(status).toBe(206);
    expect(headers["content-range"]).toBe("bytes 100-199/2048");

    const chunks = [];
    await new Promise((resolve, reject) => {
      stream.on("data", (c) => chunks.push(c));
      stream.on("end", resolve);
      stream.on("error", reject);
    });

    expect(Buffer.concat(chunks)).toHaveLength(100);
  });

  it("streams the whole file when no Range is requested", async () => {
    const { status, stream } = await backend.openReadStream("图 片/pic.png");

    expect(status).toBe(200);

    const chunks = [];
    await new Promise((resolve, reject) => {
      stream.on("data", (c) => chunks.push(c));
      stream.on("end", resolve);
      stream.on("error", reject);
    });

    expect(Buffer.concat(chunks)).toHaveLength(2048);
  });
});
