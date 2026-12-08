// Per-plugin compatibility profiles, applied in memory when Obsidian reads a plugin's main.js.
// Files on disk are never modified, so plugin updates keep the profile.
//
// "mobile-app": the plugin sees Platform.isMobileApp = true and Platform.isDesktopApp = false.
// Use it for plugins that ship a pure-browser mobile code path but, on the desktop path,
// depend on native programs (ffmpeg, LibreOffice, 7z) or Node APIs the shim does not provide.
// Obsidian itself and every other plugin keep the real Platform values.
//
// "capacitor-fs": the plugin's window.Capacitor is redirected to a stand-in whose
// Plugins.Filesystem.appendFile writes through the shim fs. Use it for plugins that take a
// Capacitor-only write path whenever Platform.isDesktop is false or the vault adapter lacks
// fs.createWriteStream, which is always the case here. Obsidian's own window.Capacitor
// (the web build, without Filesystem) is left alone, so no other plugin mistakes Ignis for
// the Obsidian mobile app.

import { registerReadTransform } from "./fs/transforms.js";

export const PLUGIN_COMPAT_PROFILES = {
  // Omni Viewer: the desktop viewers spawn ffmpeg/soffice/7z and use fs streams;
  // the mobile viewers read through the vault adapter only.
  "omni-viewer": "mobile-app",
  // Sync Vault: cloud downloads are written in chunks through Capacitor Filesystem.appendFile
  // ("Capacitor Filesystem not found" otherwise); uploads only read and already work.
  "sync-vault-ce": "capacitor-fs",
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

const CAPACITOR_GLOBAL = /\bwindow\.Capacitor\b/g;

export function applyCapacitorFsProfile(text) {
  return text.replace(CAPACITOR_GLOBAL, "window.__ignis.capacitor");
}

function base64ToBytes(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// Implements the part of @capacitor/filesystem these plugins call. Paths are absolute
// (adapter.basePath + "/" + file), exactly what the vault adapter passes to the shim fs.
export function createCapacitorFilesystem(fs) {
  return {
    async appendFile({ path, data, encoding, directory }) {
      if (directory) throw new Error(`Capacitor directory "${directory}" is not supported`);
      await fs.promises.appendFile(path, encoding ? data : base64ToBytes(data));
    },
  };
}

const TRANSFORMS = {
  "mobile-app": applyMobileAppProfile,
  "capacitor-fs": applyCapacitorFsProfile,
};

export function initPluginCompat(fs) {
  window.__ignis = window.__ignis || {};
  window.__ignis.capacitor = { Plugins: { Filesystem: createCapacitorFilesystem(fs) } };
  registerReadTransform(
    (path) => TRANSFORMS[profileForPath(path)] !== undefined,
    (data, path) => {
      const transform = TRANSFORMS[profileForPath(path)];
      const text = typeof data === "string" ? data : new TextDecoder().decode(data);
      const patched = transform(text);
      return typeof data === "string" ? patched : new TextEncoder().encode(patched);
    },
  );
}
