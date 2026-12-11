import { describe, it, expect, beforeEach } from "vitest";
import { applyMobileAppProfile, applyCapacitorProfile, createCapacitorFilesystem, needsCapacitor, profileForPath } from "./plugin-compat.js";
import { applyReadTransform } from "./fs/transforms.js";
import { initPluginCompat } from "./plugin-compat.js";

const realObsidian = {
  Plugin: class {},
  Notice: class {},
  Platform: { isMobileApp: false, isDesktopApp: true, isMobile: true, isDesktop: false, isPhone: true },
};

// Evaluate plugin code the way Obsidian does: as the body of function(require, module, exports).
function evaluatePlugin(code) {
  const module = { exports: {} };
  const required = [];
  const require = (id) => {
    required.push(id);
    return id === "obsidian" ? realObsidian : { id };
  };
  new Function("require", "module", "exports", code).call(undefined, require, module, module.exports);
  return { exports: module.exports, required };
}

describe("plugin compatibility profiles", () => {
  beforeEach(() => { globalThis.window = globalThis; delete globalThis.__ignis; });

  it("matches only listed plugins' main.js, in any config folder", () => {
    expect(profileForPath(".obsidian/plugins/omni-viewer/main.js")).toBe("mobile-app");
    expect(profileForPath("/data/vault/.obsidian-mobile/plugins/omni-viewer/main.js")).toBe("mobile-app");
    expect(profileForPath(".obsidian/plugins/omni-viewer/styles.css")).toBeUndefined();
    expect(profileForPath(".obsidian/plugins/omni-viewer/data.json")).toBeUndefined();
    expect(profileForPath(".obsidian/plugins/dataview/main.js")).toBeUndefined();
    expect(profileForPath(".obsidian/plugins/sync-vault-ce/main.js")).toBeUndefined();
    expect(profileForPath("notes/plugins/omni-viewer/main.js")).toBeUndefined();
    expect(profileForPath("notes/.obsidian/plugins/omni-viewer-x/main.js")).toBeUndefined();
  });

  it("gives the plugin a mobile-app Platform and leaves the real module untouched", () => {
    const code = applyMobileAppProfile(`
      var obsidian = require("obsidian");
      module.exports = {
        mobileApp: obsidian.Platform.isMobileApp,
        desktopApp: obsidian.Platform.isDesktopApp,
        isPhone: obsidian.Platform.isPhone,
        samePlugin: obsidian.Plugin === ${"require"}("obsidian").Plugin,
        stable: require("obsidian") === require("obsidian"),
        keys: Object.getOwnPropertyNames(obsidian).sort(),
        other: require("path").id,
      };
    `);
    const { exports, required } = evaluatePlugin(code);
    expect(exports.mobileApp).toBe(true);
    expect(exports.desktopApp).toBe(false);
    expect(exports.isPhone).toBe(true);
    expect(exports.samePlugin).toBe(true);
    expect(exports.stable).toBe(true);
    expect(exports.keys).toEqual(["Notice", "Platform", "Plugin"]);
    expect(exports.other).toBe("path");
    expect(required).toContain("path");
    expect(realObsidian.Platform.isMobileApp).toBe(false);
    expect(realObsidian.Platform.isDesktopApp).toBe(true);
  });

  it("works when the obsidian exports are non-configurable getters, like the real module", () => {
    const platform = {};
    for (const [k, v] of Object.entries(realObsidian.Platform)) Object.defineProperty(platform, k, { get: () => v, enumerable: true });
    const frozenModule = {};
    Object.defineProperty(frozenModule, "Platform", { get: () => platform, enumerable: true });
    Object.defineProperty(frozenModule, "Plugin", { value: realObsidian.Plugin, enumerable: true });
    const code = applyMobileAppProfile(`
      var o = require("obsidian");
      module.exports = [o.Platform.isMobileApp, o.Platform.isDesktopApp, o.Platform.isPhone, o.Plugin];
    `);
    const module = { exports: {} };
    new Function("require", "module", "exports", code)((id) => (id === "obsidian" ? frozenModule : {}), module, module.exports);
    expect(module.exports).toEqual([true, false, true, realObsidian.Plugin]);
    expect(platform.isMobileApp).toBe(false);
  });

  it("keeps a strict-mode prologue strict and survives a trailing line comment", () => {
    const code = applyMobileAppProfile(`"use strict";\nmodule.exports = (function () { return this === undefined; })();\n//# sourceMappingURL=x`);
    expect(evaluatePlugin(code).exports).toBe(true);
  });

  it("does not wrap twice", () => {
    const once = applyMobileAppProfile("module.exports = 1;");
    expect(applyMobileAppProfile(once)).toBe(once);
  });

  it("is applied by the fs read transform for strings and bytes", () => {
    initPluginCompat(fakeFs().fs);
    const path = ".obsidian/plugins/omni-viewer/main.js";
    const text = applyReadTransform(path, "module.exports = 1;");
    expect(text.startsWith("/* ignis-compat:mobile-app */")).toBe(true);
    const bytes = applyReadTransform(path, new TextEncoder().encode("module.exports = 1;"));
    expect(new TextDecoder().decode(bytes)).toBe(text);
    expect(applyReadTransform(".obsidian/plugins/other/main.js", "x")).toBe("x");
  });

  it("routes Sync Vault's Capacitor writes to the shim fs and leaves Obsidian's Capacitor alone", async () => {
    const { fs, calls } = fakeFs();
    // Obsidian's desktop build ships Capacitor's web runtime, which has no Filesystem plugin.
    const obsidianCapacitor = { Plugins: { CapacitorHttp: {} } };
    globalThis.Capacitor = obsidianCapacitor;
    initPluginCompat(fs);
    // Same shape as the Sync Vault 2.10.7 mobile writer (MobileFileWriter.write).
    const pluginSource =
      'module.exports = async function (bytes) { let t=window.Capacitor;' +
      'if(t&&t.Plugins&&t.Plugins.Filesystem){await t.Plugins.Filesystem.appendFile({path:"/v/a.png.sync.tmp",data:btoa(String.fromCharCode.apply(null,bytes)),directory:void 0});return "ok"}' +
      'throw new Error("Capacitor Filesystem not found") };';
    // Her setup: a phone-only config folder and a plugin folder not named after the plugin id.
    const text = applyReadTransform("/data/三火鸭鸭01/.obsidian-phone/plugins/obsidian-sync-vault-ce-2.11.1/main.js", pluginSource);
    expect(text).not.toContain("window.Capacitor");
    const write = evaluatePlugin(text).exports;
    await expect(write([0, 255, 137, 80])).resolves.toBe("ok");
    expect(calls).toEqual([["/v/a.png.sync.tmp", [0, 255, 137, 80]]]);
    expect(window.Capacitor).toBe(obsidianCapacitor);
    expect(obsidianCapacitor.Plugins.Filesystem).toBeUndefined();
    delete globalThis.Capacitor;
    expect(applyReadTransform(".obsidian/plugins/other/main.js", "window.Capacitor")).toBe("window.Capacitor");
  });

  it("applies the Capacitor stand-in by what the plugin code uses, not by name", () => {
    initPluginCompat(fakeFs().fs);
    const filesystemUser = "let t=window.Capacitor;t&&t.Plugins&&t.Plugins.Filesystem&&1";
    const appUser = "window.Capacitor.Plugins.App.getLaunchUrl()";
    const platformOnly = "window.Capacitor&&window.Capacitor.getPlatform()";
    expect(needsCapacitor(filesystemUser)).toBe(true);
    expect(needsCapacitor(appUser)).toBe(true);
    expect(needsCapacitor("globalThis.Capacitor.Plugins.Filesystem")).toBe(true);
    expect(needsCapacitor(platformOnly)).toBe(false);
    expect(needsCapacitor("Plugins.Filesystem")).toBe(false);
    expect(applyReadTransform(".obsidian/plugins/anything/main.js", filesystemUser)).toContain("window.__ignis.capacitor");
    expect(applyReadTransform(".obsidian/plugins/anything/main.js", platformOnly)).toBe(platformOnly);
    // Only plugin entry points under a config folder are touched.
    expect(applyReadTransform("notes/plugins/x/main.js", filesystemUser)).toBe(filesystemUser);
    expect(applyReadTransform(".obsidian/plugins/x/data.json", filesystemUser)).toBe(filesystemUser);
    // Reading the same file again does not rewrite it twice.
    const once = applyReadTransform(".obsidian/plugins/a/main.js", appUser);
    expect(applyReadTransform(".obsidian/plugins/a/main.js", once)).toBe(once);
  });

  it("implements the Capacitor Filesystem calls plugins make, over the shim fs", async () => {
    const { fs, files } = memoryFs({ "/v/a.md": "hello", "/v/img.bin": new Uint8Array([0, 255, 7]) });
    const f = createCapacitorFilesystem(fs);
    expect(await f.readFile({ path: "/v/a.md", encoding: "utf8" })).toEqual({ data: "hello" });
    expect(await f.readFile({ path: "file:///v/img.bin" })).toEqual({ data: btoa("\x00\xff\x07") });
    expect(await f.writeFile({ path: "/v/new/deep/b.md", data: "x", encoding: "utf8", recursive: true })).toEqual({ uri: "file:///v/new/deep/b.md" });
    expect(files.get("/v/new/deep/b.md")).toBe("x");
    expect(files.get("/v/new/deep")).toBe(DIR);
    await f.writeFile({ path: "/v/c.bin", data: btoa("\x01\x02") });
    expect(Array.from(files.get("/v/c.bin"))).toEqual([1, 2]);
    await f.appendFile({ path: "/v/a.md", data: " world", encoding: "utf8" });
    expect(files.get("/v/a.md")).toBe("hello world");
    const st = await f.stat({ path: "/v/a.md" });
    expect(st).toMatchObject({ type: "file", size: 11, mtime: 1000, uri: "file:///v/a.md" });
    const listing = await f.readdir({ path: "/v/" });
    expect(listing.files.map((e) => [e.name, e.type]).sort()).toEqual([["a.md", "file"], ["c.bin", "file"], ["img.bin", "file"], ["new", "directory"]]);
    await f.rename({ from: "/v/c.bin", to: "/v/d.bin" });
    await f.copy({ from: "/v/d.bin", to: "/v/e.bin" });
    await f.deleteFile({ path: "/v/d.bin" });
    expect([...files.keys()].filter((k) => k.endsWith(".bin")).sort()).toEqual(["/v/e.bin", "/v/img.bin"]);
    await f.rmdir({ path: "/v/new", recursive: true });
    expect([...files.keys()].some((k) => k.startsWith("/v/new"))).toBe(false);
    await expect(f.readFile({ path: "a.md", directory: "DOCUMENTS" })).rejects.toThrow(/not supported/);
    await expect(f.readFile({ path: "" })).rejects.toThrow(/path is required/);
  });

  it("accepts App listeners without firing them", async () => {
    initPluginCompat(fakeFs().fs);
    const app = window.__ignis.capacitor.Plugins.App;
    const handle = await app.addListener("appStateChange", () => { throw new Error("should not fire"); });
    await expect(handle.remove()).resolves.toBeUndefined();
    await expect(app.removeAllListeners()).resolves.toBeUndefined();
    await expect(app.getLaunchUrl()).resolves.toBeUndefined();
  });

  it("appends utf8 text as-is and rejects Capacitor directories", async () => {
    const { fs, calls } = fakeFs();
    const filesystem = createCapacitorFilesystem(fs);
    await filesystem.appendFile({ path: "/v/n.md", data: "hi", encoding: "utf8" });
    expect(calls).toEqual([["/v/n.md", "hi"]]);
    await expect(filesystem.appendFile({ path: "n.md", data: "", directory: "DOCUMENTS" })).rejects.toThrow(/not supported/);
  });

  it("rewrites every window.Capacitor reference", () => {
    expect(applyCapacitorProfile("a=window.Capacitor;b=window.Capacitor.Plugins;c=window.CapacitorX"))
      .toBe("a=window.__ignis.capacitor;b=window.__ignis.capacitor.Plugins;c=window.CapacitorX");
  });

  it("answers Homepage's launch-URL check and passes the rest through to Obsidian's Capacitor", async () => {
    const { fs } = fakeFs();
    initPluginCompat(fs);
    // Obsidian defines its own web Capacitor after the shim has loaded.
    globalThis.Capacitor = { getPlatform: () => "web", Plugins: { CapacitorHttp: { id: "http" } } };
    // Same shape as Homepage 4.6.0 hasUrlParams() on the mobile path.
    const pluginSource =
      'module.exports = async function () { let o=await window.Capacitor.Plugins.App.getLaunchUrl();if(!o)return!1;return o.url };';
    const text = applyReadTransform(".obsidian/plugins/homepage/main.js", pluginSource);
    await expect(evaluatePlugin(text).exports()).resolves.toBe(false);
    expect(window.__ignis.capacitor.getPlatform()).toBe("web");
    expect(window.__ignis.capacitor.Plugins.CapacitorHttp.id).toBe("http");
    expect(globalThis.Capacitor.Plugins.App).toBeUndefined();
    delete globalThis.Capacitor;
  });
});


function fakeFs() {
  const calls = [];
  const fs = {
    promises: {
      async appendFile(path, data) {
        calls.push([path, typeof data === "string" ? data : Array.from(data)]);
      },
    },
  };
  return { fs, calls };
}

const DIR = Symbol("dir");

// Minimal in-memory stand-in for the shim's node-style fs.promises.
function memoryFs(initial) {
  const files = new Map();
  const parents = (path) => {
    const out = [];
    for (let i = path.indexOf("/", 1); i > 0; i = path.indexOf("/", i + 1)) out.push(path.slice(0, i));
    return out;
  };
  const put = (path, data) => {
    for (const dir of parents(path)) if (!files.has(dir)) files.set(dir, DIR);
    files.set(path, data);
  };
  for (const [k, v] of Object.entries(initial)) put(k, v);
  const missing = (path) => Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
  const get = (path) => {
    if (!files.has(path)) throw missing(path);
    return files.get(path);
  };
  const size = (d) => (typeof d === "string" ? new TextEncoder().encode(d).length : d.length);
  const promises = {
    async readFile(path, encoding) {
      const d = get(path);
      if (encoding) return typeof d === "string" ? d : new TextDecoder().decode(d);
      return typeof d === "string" ? new TextEncoder().encode(d) : d;
    },
    async writeFile(path, data) {
      if (!files.has(path.slice(0, path.lastIndexOf("/")))) throw missing(path);
      put(path, data);
    },
    async appendFile(path, data) {
      const prev = files.get(path) ?? "";
      put(path, typeof prev === "string" && typeof data === "string" ? prev + data : data);
    },
    async unlink(path) { get(path); files.delete(path); },
    async mkdir(path) { put(path, DIR); },
    async rmdir(path) { for (const k of [...files.keys()]) if (k === path || k.startsWith(path + "/")) files.delete(k); },
    async readdir(path) {
      return [...files.keys()].filter((k) => k.startsWith(path + "/") && !k.slice(path.length + 1).includes("/")).map((k) => k.slice(path.length + 1));
    },
    async stat(path) {
      const d = get(path);
      const dir = d === DIR;
      return { size: dir ? 0 : size(d), mtime: new Date(1000), ctime: new Date(500), isDirectory: () => dir, isFile: () => !dir };
    },
    async rename(from, to) { put(to, get(from)); files.delete(from); },
    async copyFile(from, to) { put(to, get(from)); },
  };
  return { fs: { promises }, files };
}
