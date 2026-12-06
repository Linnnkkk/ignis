import test from "node:test";
import assert from "node:assert/strict";
import { initWechatImages, isWechatImageUrl } from "./wechat-images.js";
import { proxyFetch } from "../../shim/src/util/proxy/proxy.js";

const source = "https://mmbiz.qpic.cn/a?wx_fmt=png";
const flush = async () => { for (let n = 0; n < 12; n++) await Promise.resolve(); };
const response = (type = "image/png", status = 200, body = new ArrayBuffer(8)) =>
  ({ status, headers: { "Content-Type": type }, body });
const img = (src = source) => ({
  tagName: "IMG", isConnected: true, source: src,
  getAttribute() { return this.source; },
  setAttribute(_key, value) { this.source = value; },
});

function harness(images = [], request = async () => response()) {
  let callback;
  const revoked = [], blobs = [], warnings = [], calls = [];
  const handlers = new Map();
  let disconnected = false;
  const root = {
    querySelectorAll: () => images,
    addEventListener: (name, fn) => handlers.set(name, fn),
    removeEventListener: (name) => handlers.delete(name),
  };
  const stop = initWechatImages({ root,
    request: (options) => { calls.push(options); return request(options); },
    Observer: class {
      constructor(fn) { callback = fn; }
      observe(_root, options) {
        assert.deepEqual(options, { subtree: true, childList: true, attributes: true, attributeFilter: ["src"] });
      }
      disconnect() { disconnected = true; }
    },
    objectUrls: {
      createObjectURL(blob) { blobs.push(blob); return `blob:test/${blobs.length}`; },
      revokeObjectURL(url) { revoked.push(url); },
    },
    warn: (error) => warnings.push(error.message),
  });
  return { stop, calls, blobs, revoked, warnings, handlers,
    changed: (target) => callback([{ type: "attributes", target }]),
    nodes: (addedNodes = []) => callback([{ type: "childList", addedNodes }]),
    get disconnected() { return disconnected; },
  };
}

test("only literal HTTPS WeChat image authorities are accepted", () => {
  for (const url of [source, "https://mmbiz.qlogo.cn/x", "https://MMBIZ.QPIC.CN:443/x"]) {
    assert.equal(isWechatImageUrl(url), true, url);
  }
  for (const url of ["http://mmbiz.qpic.cn/a", "//mmbiz.qpic.cn/a",
    "https://mmbiz.qpic.cn.evil.test/a", "https://evil-mmbiz.qpic.cn/a",
    "https://mmbiz.qpic.cn@evil.test/a", "https://user@mmbiz.qpic.cn/a",
    "https://@mmbiz.qpic.cn/a", "https://mmbiz.qpic.cn:444/a",
    "https://mmbiz.qpic.cn./a", "https://%6dmbiz.qpic.cn/a",
    "https://mmbiz.qpic.cn\\@evil.test/a", " https://mmbiz.qpic.cn/a", null]) {
    assert.equal(isWechatImageUrl(url), false, String(url));
  }
});

test("initial scan uses GET and only explicit image Accept and UA; self mutations do not repeat", async () => {
  const image = img();
  const h = harness([image, img("https://example.com/a")]);
  await flush();
  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.calls[0], { url: source, method: "GET", headers: {
    Accept: "image/avif,image/webp,image/png,image/jpeg,image/gif,image/bmp,image/x-icon",
    "User-Agent": "Mozilla/5.0",
  } });
  assert.equal(image.source, "blob:test/1");
  assert.equal(h.blobs[0].type, "image/png");
  h.changed(image);
  assert.equal(h.calls.length, 1);
  h.stop();
  assert.equal(image.source, source);
  assert.deepEqual(h.revoked, ["blob:test/1"]);
  assert.equal(h.disconnected, true);
  assert.equal(h.handlers.size, 0);
});

test("existing proxyFetch transports sanitized headers and decodes the binary response", async () => {
  const previousWindow = globalThis.window;
  const nativeCalls = [];
  globalThis.window = { __originalFetch: async (url, options) => {
    nativeCalls.push({ url, options });
    return { ok: true, json: async () => ({ status: 200,
      headers: { "content-type": "image/png" }, body: "AQID" }) };
  } };
  const image = img();
  const h = harness([image], proxyFetch);
  try {
    await flush();
    assert.equal(nativeCalls.length, 1);
    assert.equal(nativeCalls[0].url, "/api/proxy");
    const payload = JSON.parse(nativeCalls[0].options.body);
    assert.equal(payload.method, "GET");
    assert.deepEqual(Object.keys(payload.headers).sort(), ["Accept", "User-Agent"]);
    assert.equal(payload.body, null);
    assert.equal(h.blobs[0].size, 3);
    assert.equal(image.source, "blob:test/1");
  } finally {
    h.stop();
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test("added subtrees and src edits are scanned, detached blobs released", async () => {
  const h = harness();
  const image = img("https://example.com/a");
  h.nodes([{ querySelectorAll: () => [image] }]);
  assert.equal(h.calls.length, 0);
  image.source = source;
  h.changed(image);
  await flush();
  assert.equal(image.source, "blob:test/1");
  image.source = "https://mmbiz.qlogo.cn/b";
  h.changed(image);
  await flush();
  assert.equal(image.source, "blob:test/2");
  assert.deepEqual(h.revoked, ["blob:test/1"]);
  image.isConnected = false;
  h.nodes();
  assert.deepEqual(h.revoked, ["blob:test/1", "blob:test/2"]);
  h.stop();
});

test("rejects invalid status, mime, empty and oversized body without replacing src or retry loops", async () => {
  for (const result of [response("image/svg+xml"), response("text/html"),
    response("application/octet-stream"), response("image/png", 403),
    response("image/png", 200, new ArrayBuffer(0)),
    response("image/png", 200, new ArrayBuffer(12 * 1024 * 1024 + 1)),
    { ...response(), headers: { "content-type": "image/png", "content-length": 13 * 1024 * 1024 } }]) {
    const image = img();
    const h = harness([image], async () => result);
    await flush();
    assert.equal(image.source, source);
    assert.equal(h.blobs.length, 0);
    assert.equal(h.warnings.length, 1);
    h.changed(image);
    await flush();
    assert.equal(h.calls.length, 1);
    h.stop();
  }
});

test("common raster MIME types accepted including case and parameters", async () => {
  for (const mime of ["IMAGE/JPEG; charset=binary", "image/gif", "image/webp", "image/avif", "image/bmp", "image/x-icon", "image/vnd.microsoft.icon"]) {
    const image = img();
    const h = harness([image], async () => response(mime));
    await flush();
    assert.match(image.source, /^blob:/);
    h.stop();
  }
});

test("proxy failure and blob decode failure retain original and emit only local diagnostics", async () => {
  const image = img();
  const h = harness([image], async () => { throw new Error("Proxy disabled"); });
  await flush();
  assert.equal(image.source, source);
  assert.deepEqual(h.warnings, ["Proxy disabled"]);
  h.stop();
  const good = harness([image]);
  await flush();
  good.handlers.get("error")({ target: image });
  assert.match(image.source, /^data:image\/png;base64,/);
  assert.equal(good.warnings.length, 0);
  good.changed(image);
  assert.equal(good.calls.length, 1);
  good.handlers.get("error")({ target: image });
  assert.equal(image.source, source);
  assert.equal(good.warnings.length, 1);
  good.changed(image);
  assert.equal(good.calls.length, 1);
  assert.deepEqual(good.revoked, ["blob:test/1"]);
  good.stop();
});

test("stale src, removal, reinsert and unload requests never write back", async () => {
  for (const reason of ["src", "remove", "reinsert", "unload"]) {
    let resolve;
    const image = img();
    const h = harness([image], () => new Promise((done) => { resolve = done; }));
    const oldResolve = resolve;
    if (reason === "src") { image.source = "https://example.com/new"; h.changed(image); }
    if (reason === "remove" || reason === "reinsert") {
      image.isConnected = false;
      h.nodes();
      if (reason === "reinsert") { image.isConnected = true; h.nodes([image]); }
    }
    if (reason === "unload") h.stop();
    oldResolve(response());
    await flush();
    assert.equal(h.blobs.length, 0, reason);
    if (reason === "reinsert") {
      resolve(response());
      await flush();
      assert.equal(h.blobs.length, 1);
    }
    h.stop();
  }
});

test("a changed src is checked immediately after await, even before observer delivery", async () => {
  let resolve;
  const image = img();
  const h = harness([image], () => new Promise((done) => { resolve = done; }));
  image.source = "https://example.com/new";
  resolve(response());
  await flush();
  assert.equal(image.source, "https://example.com/new");
  assert.equal(h.blobs.length, 0);
  h.stop();
});

test("successful data fallback is not fetched again and unload restores the original URL", async () => {
  const image = img();
  const h = harness([image]);
  await flush();
  h.handlers.get('error')({ target: image });
  const dataUrl = image.source;
  assert.match(dataUrl, /^data:image\/png;base64,/);
  h.changed(image);
  h.handlers.get('load')({ target: image });
  assert.equal(h.calls.length, 1);
  assert.equal(h.warnings.length, 0);
  assert.deepEqual(h.revoked, ['blob:test/1']);
  h.stop();
  assert.equal(image.source, source);
  assert.equal(h.handlers.size, 0);
});

test("concurrency capped at four and removed queued images never start", async () => {
  const pending = [];
  const images = Array.from({ length: 7 }, (_, n) => img(`${source}&n=${n}`));
  const h = harness(images, () => new Promise((done) => pending.push(done)));
  assert.equal(h.calls.length, 4);
  images[4].isConnected = false;
  h.nodes();
  pending.shift()(response());
  await flush();
  assert.equal(h.calls.length, 5);
  assert.equal(h.calls[4].url, images[5].source);
  h.stop();
  for (const resolve of pending) resolve(response());
  await flush();
  assert.equal(h.calls.length, 5);
  assert.equal(h.blobs.length, 1);
  assert.deepEqual(h.revoked, ["blob:test/1"]);
});
