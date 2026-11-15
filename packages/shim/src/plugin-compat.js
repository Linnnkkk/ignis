// Per-plugin compatibility profiles, applied in memory when Obsidian reads a plugin's main.js.
// Files on disk are never modified, so plugin updates keep the profile.
//
// "mobile-app": the plugin sees Platform.isMobileApp = true and Platform.isDesktopApp = false.
// Use it for plugins that ship a pure-browser mobile code path but, on the desktop path,
// depend on native programs (ffmpeg, LibreOffice, 7z) or Node APIs the shim does not provide.
// Obsidian itself and every other plugin keep the real Platform values.

import { registerReadTransform } from "./fs/transforms.js";

export const PLUGIN_COMPAT_PROFILES = {
  // Omni Viewer: the desktop viewers spawn ffmpeg/soffice/7z and use fs streams;
  // the mobile viewers read through the vault adapter only.
  "omni-viewer": "mobile-app",
};

const PLUGIN_MAIN = /(?:^|\/)\.obsidian\/plugins\/([^/]+)\/main\.js$/;

// Obsidian evaluates main.js as the body of function(require, module, exports).
// Wrapping the original code in an inner function keeps its "use strict" prologue and `this`,
// and shadows only `require`.
const MOBILE_APP_MARKER = "/* ignis-compat:mobile-app */";
const MOBILE_APP_PREFIX =
  MOBILE_APP_MARKER + ";(function (require) {\n";
// Real Obsidian exports are non-configurable, so the replacement descriptors are swapped in
// before the copies are created instead of redefining the properties afterwards.
const MOBILE_APP_SUFFIX =
  "\n}).call(this, (function (originalRequire) {\n" +
  "  var wrapped = null;\n" +
  "  return function (id) {\n" +
  "    var mod = originalRequire(id);\n" +
  "    if (id !== \"obsidian\" || !mod || !mod.Platform) return mod;\n" +
  "    if (wrapped) return wrapped;\n" +
  "    var platformProps = Object.getOwnPropertyDescriptors(mod.Platform);\n" +
  "    platformProps.isMobileApp = { value: true, enumerable: true };\n" +
  "    platformProps.isDesktopApp = { value: false, enumerable: true };\n" +
  "    var moduleProps = Object.getOwnPropertyDescriptors(mod);\n" +
  "    moduleProps.Platform = { value: Object.create(mod.Platform, platformProps), enumerable: true };\n" +
  "    wrapped = Object.create(mod, moduleProps);\n" +
  "    return wrapped;\n" +
  "  };\n" +
  "})(require));\n";

export function profileForPath(path) {
  const match = PLUGIN_MAIN.exec(path);
  return match ? PLUGIN_COMPAT_PROFILES[match[1]] : undefined;
}

export function applyMobileAppProfile(text) {
  if (text.startsWith(MOBILE_APP_MARKER)) return text;
  return MOBILE_APP_PREFIX + text + MOBILE_APP_SUFFIX;
}

export function initPluginCompat() {
  registerReadTransform(
    (path) => profileForPath(path) === "mobile-app",
    (data) => {
      const text = typeof data === "string" ? data : new TextDecoder().decode(data);
      const patched = applyMobileAppProfile(text);
      return typeof data === "string" ? patched : new TextEncoder().encode(patched);
    },
  );
}
