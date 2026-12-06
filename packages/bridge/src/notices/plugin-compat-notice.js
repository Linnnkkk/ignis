import { Notice, apiVersion } from "obsidian";
import { isNewer } from "../util/version.js";

// Obsidian loads a community plugin even when its manifest asks for a newer
// app (minAppVersion); the plugin then fails or misbehaves without saying why.
// After startup, tell the user in plain words which enabled plugins need a
// newer Obsidian and where to import one. Each plugin version is reported once
// per Obsidian version so the notice does not repeat on every launch.

const SHOWN_KEY = "vitreus:plugin-compat-shown";

function incompatiblePlugins(manifests, enabledIds, appVersion) {
  const out = [];

  for (const id of enabledIds) {
    const manifest = manifests[id];

    if (manifest && isNewer(manifest.minAppVersion, appVersion)) {
      out.push({
        id,
        name: manifest.name || id,
        version: manifest.version || "",
        minAppVersion: manifest.minAppVersion,
      });
    }
  }

  return out;
}

function compatNoticeText(plugins, appVersion) {
  const list = plugins
    .map((p) => `「${p.name}」（需要 ${p.minAppVersion}）`)
    .join("、");

  return (
    `${list}需要更新版本的 Obsidian，当前组件包是 ${appVersion}，插件可能无法正常使用。` +
    "可在 Vitreus「设置 → 更换组件包」导入新版 Obsidian。"
  );
}

function shownKey(plugin, appVersion) {
  return `${plugin.id}@${plugin.version}@${appVersion}`;
}

function readShown(storage) {
  try {
    const value = JSON.parse(storage.getItem(SHOWN_KEY) || "[]");
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

// Returns the plugins to report now and records them as shown.
function takeUnreported(plugins, appVersion, storage) {
  const shown = readShown(storage);
  const fresh = plugins.filter((p) => !shown.includes(shownKey(p, appVersion)));

  if (fresh.length > 0) {
    try {
      const keys = shown.concat(fresh.map((p) => shownKey(p, appVersion)));
      storage.setItem(SHOWN_KEY, JSON.stringify(keys.slice(-200)));
    } catch {
      // Storage full or unavailable: the notice may show again next launch.
    }
  }

  return fresh;
}

function initPluginCompatNotice(app, { storage = window.localStorage, appVersion = apiVersion } = {}) {
  let cancelled = false;

  app.workspace.onLayoutReady(() => {
    if (cancelled || !app.plugins || !appVersion) {
      return;
    }

    const enabled = Array.from(app.plugins.enabledPlugins || []);
    const plugins = incompatiblePlugins(app.plugins.manifests || {}, enabled, appVersion);
    const fresh = takeUnreported(plugins, appVersion, storage);

    if (fresh.length > 0) {
      new Notice(compatNoticeText(fresh, appVersion), 15000);
    }
  });

  return () => {
    cancelled = true;
  };
}

export {
  initPluginCompatNotice,
  incompatiblePlugins,
  compatNoticeText,
  takeUnreported,
};
