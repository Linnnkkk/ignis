import { afterEach, test, expect, vi } from "vitest";
import https from "node:https";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";

const require = createRequire(import.meta.url);
const { relayOnce } = require("./relay.js");

afterEach(() => vi.restoreAllMocks());

function relay(method, length, status = 200, data = []) {
  vi.spyOn(https, "request").mockImplementation((_url, _options, respond) => {
    const req = new EventEmitter();
    req.end = () => {
      const res = Readable.from(data);
      res.statusCode = status;
      res.headers = { "content-length": length, "content-encoding": "gzip" };
      respond(res);
    };
    return req;
  });
  return relayOnce({ method, url: "https://example.org/file", headers: {} });
}

test.each(["60000000", "0", "42"])("HEAD preserves %s without reading a gzip payload", async (length) => {
  const result = await relay("HEAD", length);
  expect(result.body).toBe("");
  expect(result.headers["content-length"]).toBe(length);
  expect(result.headers["content-encoding"]).toBeUndefined();
});

test.each([undefined, "", "1.5", "-1", "1e3", "9007199254740992", 42])(
  "drops invalid HEAD length %s", async (length) => {
    expect((await relay("HEAD", length)).headers["content-length"]).toBeUndefined();
  },
);

test("HEAD error length is not the object's size", async () => {
  const result = await relay("HEAD", "52", 404);
  expect(result.status).toBe(404);
  expect(result.headers["content-length"]).toBeUndefined();
});

test("GET still limits oversized bodies", async () => {
  expect(await relay("GET", "60000000")).toEqual({ tooLarge: true });
});

test("GET still decompresses gzip and strips stale lengths", async () => {
  const data = gzipSync("hello");
  const result = await relay("GET", String(data.length), 200, [data]);
  expect(Buffer.from(result.body, "base64").toString()).toBe("hello");
  expect(result.headers["content-length"]).toBeUndefined();
});
