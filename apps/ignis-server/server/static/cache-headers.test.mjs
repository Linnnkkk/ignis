import { describe, it, expect } from "vitest";
import { createRequire } from "module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { versionedSrc, contentVersionedSrc, cacheControlFor } = require("./cache-headers.js");

describe("contentVersionedSrc", () => {
  it("busts an immutable URL when bundle bytes change at the same version", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ignis-cache-test-"));
    const asset = path.join(dir, "shim-loader.js");
    fs.writeFileSync(asset, "old bridge");
    const oldUrl = contentVersionedSrc("shim-loader.js", "0.8.18-mod.4", asset);
    expect(contentVersionedSrc("shim-loader.js", "0.8.18-mod.4", asset)).toBe(oldUrl);
    fs.writeFileSync(asset, "bridge with wechat images");
    const newUrl = contentVersionedSrc("shim-loader.js", "0.8.18-mod.4", asset);
    expect(newUrl).not.toBe(oldUrl);
    expect(newUrl).toMatch(/^shim-loader\.js\?v=0\.8\.18-mod\.4-[a-f0-9]{64}$/);
  });
});

describe("versionedSrc", () => {
  it("appends ?v when the src has no query", () => {
    expect(versionedSrc("app.js", "1.13.7")).toBe("app.js?v=1.13.7");
  });

  it("appends &v when the src already has a query", () => {
    expect(versionedSrc("a.js?x=1", "1.13.7")).toBe("a.js?x=1&v=1.13.7");
  });

  it("leaves the src unchanged when the version is missing", () => {
    expect(versionedSrc("app.js", null)).toBe("app.js");
  });
});

describe("cacheControlFor", () => {
  it("is immutable for a versioned asset", () => {
    expect(cacheControlFor("/app.js", true)).toBe(
      "public, max-age=31536000, immutable",
    );
  });

  it("is a short cache for an unversioned asset", () => {
    expect(cacheControlFor("/app.js", false)).toBe("public, max-age=300");
  });

  it("covers css, fonts, wasm, and sourcemaps", () => {
    for (const p of [
      "/app.css",
      "/x.woff2",
      "/x.ttf",
      "/x.wasm",
      "/x.js.map",
    ]) {
      expect(cacheControlFor(p, true)).toContain("immutable");
    }
  });

  it("leaves unmanaged paths to express.static", () => {
    expect(cacheControlFor("/api/bootstrap", false)).toBeNull();
    expect(cacheControlFor("/image.png", true)).toBeNull();
    expect(cacheControlFor("/", false)).toBeNull();
  });
});
