import { describe, it, expect } from "vitest";
import { applyMobileAppProfile, profileForPath } from "./plugin-compat.js";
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
  it("matches only listed plugins' main.js", () => {
    expect(profileForPath(".obsidian/plugins/omni-viewer/main.js")).toBe("mobile-app");
    expect(profileForPath(".obsidian/plugins/omni-viewer/styles.css")).toBeUndefined();
    expect(profileForPath(".obsidian/plugins/omni-viewer/data.json")).toBeUndefined();
    expect(profileForPath(".obsidian/plugins/dataview/main.js")).toBeUndefined();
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
    initPluginCompat();
    const path = ".obsidian/plugins/omni-viewer/main.js";
    const text = applyReadTransform(path, "module.exports = 1;");
    expect(text.startsWith("/* ignis-compat:mobile-app */")).toBe(true);
    const bytes = applyReadTransform(path, new TextEncoder().encode("module.exports = 1;"));
    expect(new TextDecoder().decode(bytes)).toBe(text);
    expect(applyReadTransform(".obsidian/plugins/other/main.js", "x")).toBe("x");
  });
});
