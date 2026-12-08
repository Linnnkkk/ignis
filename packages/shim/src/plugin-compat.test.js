import { describe, it, expect, beforeEach } from "vitest";
import { applyMobileAppProfile, applyCapacitorProfile, createCapacitorFilesystem, profileForPath } from "./plugin-compat.js";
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

  it("matches only listed plugins' main.js", () => {
    expect(profileForPath(".obsidian/plugins/omni-viewer/main.js")).toBe("mobile-app");
    expect(profileForPath(".obsidian/plugins/omni-viewer/styles.css")).toBeUndefined();
    expect(profileForPath(".obsidian/plugins/omni-viewer/data.json")).toBeUndefined();
    expect(profileForPath(".obsidian/plugins/dataview/main.js")).toBeUndefined();
    expect(profileForPath(".obsidian/plugins/sync-vault-ce/main.js")).toBe("capacitor");
    expect(profileForPath(".obsidian/plugins/homepage/main.js")).toBe("capacitor");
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
    const text = applyReadTransform(".obsidian/plugins/sync-vault-ce/main.js", pluginSource);
    expect(text).not.toContain("window.Capacitor");
    const write = evaluatePlugin(text).exports;
    await expect(write([0, 255, 137, 80])).resolves.toBe("ok");
    expect(calls).toEqual([["/v/a.png.sync.tmp", [0, 255, 137, 80]]]);
    expect(window.Capacitor).toBe(obsidianCapacitor);
    expect(obsidianCapacitor.Plugins.Filesystem).toBeUndefined();
    delete globalThis.Capacitor;
    expect(applyReadTransform(".obsidian/plugins/other/main.js", "window.Capacitor")).toBe("window.Capacitor");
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
