import { afterEach, describe, expect, it, vi } from "vitest";
import https from "node:https";
import http from "node:http";
import { createRequire } from "node:module";
import { gzipSync } from "node:zlib";

const require = createRequire(import.meta.url);
const { relayOnce, openRelayStream } = require("./relay.js");

let server;

afterEach(async () => {
  vi.restoreAllMocks();
  await new Promise((done) => server.close(done));
});

// A real HTTP upstream; only the TLS hop is replaced, so Node parses HEAD the way it does in use.
async function upstream(status, headers, body) {
  server = http.createServer((req, res) => {
    res.writeHead(status, headers);
    res.end(req.method === "HEAD" ? undefined : body);
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address();

  vi.spyOn(https, "request").mockImplementation((_url, options, respond) =>
    http.request(
      { host: "127.0.0.1", port, method: options.method, agent: false },
      respond,
    ),
  );
}

async function buffered(method) {
  const res = await relayOnce({ url: "https://s3.example/o", method, headers: {} });

  return { ...res, body: Buffer.from(res.body, "base64") };
}

async function streamed(method) {
  const res = await openRelayStream({ url: "https://s3.example/o", method, headers: {} });
  const [source, decompressor] = res.bodyStreams;
  const chunks = [];

  for await (const chunk of decompressor ? source.pipe(decompressor) : source) {
    chunks.push(chunk);
  }

  return { status: res.status, headers: res.headers, body: Buffer.concat(chunks) };
}

describe.each([
  ["buffered", buffered],
  ["streamed", streamed],
])("HEAD through the %s relay", (_name, relay) => {
  it.each(["0", "42", "60000000"])("keeps an object size of %s", async (size) => {
    await upstream(200, { "content-length": size });
    const res = await relay("HEAD");

    expect(res.headers["content-length"]).toBe(size);
    expect(res.body).toHaveLength(0);
  });

  it("accepts a lowercase method and a gzip object", async () => {
    await upstream(200, { "content-length": "60000000", "content-encoding": "gzip" });
    const res = await relay("head");

    expect(res.headers["content-length"]).toBe("60000000");
    expect(res.body).toHaveLength(0);
  });

  it("does not report a size the upstream did not send", async () => {
    await upstream(200, {});
    expect((await relay("HEAD")).headers).not.toHaveProperty("content-length");
  });

  it("does not report a size too large to be exact", async () => {
    await upstream(200, { "content-length": "9007199254740993" });
    expect((await relay("HEAD")).headers).not.toHaveProperty("content-length");
  });

  it("does not report an error page's length as the object's size", async () => {
    await upstream(404, { "content-length": "52" });
    const res = await relay("HEAD");

    expect(res.status).toBe(404);
    expect(res.headers).not.toHaveProperty("content-length");
  });

  it("still decompresses a GET and drops its stale length", async () => {
    const data = gzipSync("hello");
    await upstream(200, { "content-length": data.length, "content-encoding": "gzip" }, data);
    const res = await relay("GET");

    expect(res.body.toString()).toBe("hello");
    expect(res.headers).not.toHaveProperty("content-length");
  });
});

it("still refuses an oversized buffered GET", async () => {
  await upstream(200, { "content-length": "60000000" });
  await expect(buffered("GET")).rejects.toMatchObject({ statusCode: 413 });
});
