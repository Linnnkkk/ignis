// Per-plugin compatibility profiles, applied in memory when Obsidian reads a plugin's main.js.
// Files on disk are never modified, so plugin updates keep the profile.
//
// "mobile-app": the plugin sees Platform.isMobileApp = true and Platform.isDesktopApp = false.
// Use it for plugins that ship a pure-browser mobile code path but, on the desktop path,
// depend on native programs (ffmpeg, LibreOffice, 7z) or Node APIs the shim does not provide.
// Obsidian itself and every other plugin keep the real Platform values.
//
// "capacitor" is not listed here: it applies to every plugin whose code reaches for the
// native plugins of the Obsidian mobile app (window.Capacitor ... Plugins.Filesystem /
// Plugins.App), whatever its folder is called. Its window.Capacitor is redirected to a
// stand-in layered over Obsidian's own (the web build), adding Filesystem (backed by the
// shim fs) and App (no launch URL, inert listeners). Obsidian's own window.Capacitor is left
// alone, so no other plugin mistakes Ignis for the Obsidian mobile app.
// Sync Vault downloads (Filesystem.appendFile) and Homepage "Open on startup"
// (App.getLaunchUrl) are the plugins this was written for.

import { registerReadTransform } from "./fs/transforms.js";

export const PLUGIN_COMPAT_PROFILES = {
  // Omni Viewer: the desktop viewers spawn ffmpeg/soffice/7z and use fs streams;
  // the mobile viewers read through the vault adapter only.
  "omni-viewer": "mobile-app",
};

// The config folder is .obsidian unless the user picked another (Settings > Files and links >
// Override config folder); Obsidian requires it to start with a dot.
const PLUGIN_MAIN = /(?:^|\/)\.[^/]+\/plugins\/([^/]+)\/main\.js$/;

export function isPluginMain(path) {
  return PLUGIN_MAIN.test(path);
}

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

const CAPACITOR_GLOBAL = /\b(?:window|globalThis)\.Capacitor\b/g;
const CAPACITOR_NATIVE_USE = /\bPlugins\.(?:Filesystem|App)\b|\bgetLaunchUrl\b/;

// True for plugin code that reaches for window.Capacitor's Filesystem or App plugin.
export function needsCapacitor(text) {
  CAPACITOR_GLOBAL.lastIndex = 0;
  const found = CAPACITOR_GLOBAL.test(text) && CAPACITOR_NATIVE_USE.test(text);
  CAPACITOR_GLOBAL.lastIndex = 0;
  return found;
}

export function applyCapacitorProfile(text) {
  return text.replace(CAPACITOR_GLOBAL, "window.__ignis.capacitor");
}

function base64ToBytes(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function bytesToBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

// Capacitor accepts absolute paths or file:// URIs when no Directory is given; plugins pass
// adapter.basePath + "/" + file, which is what the vault adapter hands the shim fs.
function nativePath(path, directory) {
  if (directory) throw new Error(`Capacitor directory "${directory}" is not supported`);
  if (typeof path !== "string" || path === "") throw new Error("Capacitor Filesystem: path is required");
  return path.startsWith("file://") ? decodeURIComponent(path.slice("file://".length)) : path;
}

function toData(data, encoding) {
  return encoding ? data : base64ToBytes(data);
}

function statResult(path, st) {
  const time = (d) => (d instanceof Date ? d.getTime() : Number(d) || 0);
  return {
    type: st.isDirectory() ? "directory" : "file",
    size: st.size ?? 0,
    mtime: time(st.mtime),
    ctime: time(st.ctime ?? st.birthtime ?? st.mtime),
    uri: "file://" + path,
  };
}

// Implements @capacitor/filesystem (v5/v6 API) over the shim fs for plugins that write the
// vault the way the Obsidian mobile app lets them. Data is base64 unless an encoding is given.
export function createCapacitorFilesystem(fs) {
  const p = fs.promises;
  const parentOf = (path) => path.slice(0, Math.max(path.lastIndexOf("/"), 0));
  return {
    async readFile({ path, encoding, directory }) {
      const target = nativePath(path, directory);
      if (encoding) return { data: await p.readFile(target, "utf8") };
      const data = await p.readFile(target);
      const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
      return { data: bytesToBase64(bytes) };
    },
    async writeFile({ path, data, encoding, directory, recursive }) {
      const target = nativePath(path, directory);
      if (recursive && parentOf(target)) await p.mkdir(parentOf(target), { recursive: true });
      await p.writeFile(target, toData(data, encoding));
      return { uri: "file://" + target };
    },
    async appendFile({ path, data, encoding, directory }) {
      await p.appendFile(nativePath(path, directory), toData(data, encoding));
    },
    async deleteFile({ path, directory }) {
      await p.unlink(nativePath(path, directory));
    },
    async mkdir({ path, directory, recursive }) {
      await p.mkdir(nativePath(path, directory), { recursive: !!recursive });
    },
    async rmdir({ path, directory, recursive }) {
      await p.rmdir(nativePath(path, directory), { recursive: !!recursive });
    },
    async readdir({ path, directory }) {
      const dir = nativePath(path, directory).replace(/\/+$/, "");
      const names = await p.readdir(dir);
      const files = [];
      for (const name of names) {
        const full = dir + "/" + name;
        files.push({ name, ...statResult(full, await p.stat(full)) });
      }
      return { files };
    },
    async stat({ path, directory }) {
      const target = nativePath(path, directory);
      return statResult(target, await p.stat(target));
    },
    async getUri({ path, directory }) {
      return { uri: "file://" + nativePath(path, directory) };
    },
    async rename({ from, to, directory, toDirectory }) {
      await p.rename(nativePath(from, directory), nativePath(to, toDirectory ?? directory));
    },
    async copy({ from, to, directory, toDirectory }) {
      const target = nativePath(to, toDirectory ?? directory);
      await p.copyFile(nativePath(from, directory), target);
      return { uri: "file://" + target };
    },
    async checkPermissions() {
      return { publicStorage: "granted" };
    },
    async requestPermissions() {
      return { publicStorage: "granted" };
    },
  };
}

// @capacitor/app: deep links reach Obsidian only after it has loaded, never as a launch URL,
// so the app was never "launched with a URL" (Capacitor resolves undefined in that case).
// Lifecycle events (appStateChange, backButton, appUrlOpen) are not forwarded; listeners are
// accepted and simply never fire, so plugins that register them keep loading.
export const capacitorApp = {
  async getLaunchUrl() {
    return undefined;
  },
  async addListener() {
    return { async remove() {} };
  },
  async removeAllListeners() {},
};

// Layered over Obsidian's own Capacitor so getPlatform(), CapacitorHttp and the rest keep
// working. Built on first use because Obsidian defines window.Capacitor after the shim loads.
export function createCapacitorStandIn(fs, base) {
  const plugins = Object.create(base?.Plugins ?? null);
  plugins.Filesystem = createCapacitorFilesystem(fs);
  plugins.App = capacitorApp;
  const standIn = Object.create(base ?? null);
  standIn.Plugins = plugins;
  return standIn;
}

export function initPluginCompat(fs) {
  window.__ignis = window.__ignis || {};
  let cached = null;
  Object.defineProperty(window.__ignis, "capacitor", {
    configurable: true,
    enumerable: true,
    get() {
      const base = window.Capacitor;
      if (!cached || cached.base !== base) cached = { base, standIn: createCapacitorStandIn(fs, base) };
      return cached.standIn;
    },
  });
  registerReadTransform(isPluginMain, (data, path) => {
    const text = typeof data === "string" ? data : new TextDecoder().decode(data);
    const patched = patchPluginSource(text, path);
    if (patched === text) return data;
    return typeof data === "string" ? patched : new TextEncoder().encode(patched);
  });
}

// Profiles listed by folder name first, then the Capacitor stand-in for any plugin that needs it.
export function patchPluginSource(text, path) {
  let out = text;
  if (profileForPath(path) === "mobile-app") out = applyMobileAppProfile(out);
  if (needsCapacitor(out)) out = applyCapacitorProfile(out);
  return out;
}
