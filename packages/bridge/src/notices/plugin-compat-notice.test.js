import { describe, expect, it, vi } from "vitest";

const notices = [];
vi.mock("obsidian", () => ({
  apiVersion: "1.12.7",
  Notice: class {
    constructor(text, timeout) {
      notices.push({ text, timeout });
    }
  },
}));

const { initPluginCompatNotice, incompatiblePlugins, compatNoticeText, takeUnreported } =
  await import("./plugin-compat-notice.js");

function memoryStorage(initial = {}) {
  const data = { ...initial };
  return {
    getItem: (k) => (k in data ? data[k] : null),
    setItem: (k, v) => {
      data[k] = String(v);
    },
    data,
  };
}

const manifests = {
  templater: { id: "templater", name: "Templater", version: "2.27.0", minAppVersion: "1.13.0" },
  dataview: { id: "dataview", name: "Dataview", version: "0.5.70", minAppVersion: "0.13.11" },
  tasks: { id: "tasks", name: "Tasks", version: "7.0.0", minAppVersion: "1.12.7" },
  odd: { id: "odd", name: "Odd", version: "1.0.0", minAppVersion: "latest" },
  future: { id: "future", name: "Future", version: "1.0.0", minAppVersion: "1.14.2" },
};

describe("plugin compatibility notice", () => {
  it("lists only enabled plugins that need a newer Obsidian", () => {
    const list = incompatiblePlugins(manifests, ["templater", "dataview", "tasks", "odd", "missing"], "1.12.7");
    expect(list.map((p) => p.id)).toEqual(["templater"]);
    expect(incompatiblePlugins(manifests, ["templater", "future"], "1.15.1")).toEqual([]);
  });

  it("explains in Chinese what to do", () => {
    const text = compatNoticeText(incompatiblePlugins(manifests, ["templater", "future"], "1.12.7"), "1.12.7");
    expect(text).toContain("「Templater」（需要 1.13.0）、「Future」（需要 1.14.2）");
    expect(text).toContain("当前组件包是 1.12.7");
    expect(text).toContain("更换组件包");
  });

  it("reports each plugin version once per Obsidian version", () => {
    const storage = memoryStorage();
    const list = incompatiblePlugins(manifests, ["templater"], "1.12.7");
    expect(takeUnreported(list, "1.12.7", storage)).toHaveLength(1);
    expect(takeUnreported(list, "1.12.7", storage)).toHaveLength(0);
    const updated = [{ ...list[0], version: "2.28.0" }];
    expect(takeUnreported(updated, "1.12.7", storage)).toHaveLength(1);
    expect(takeUnreported(list, "1.13.5", storage)).toHaveLength(1);
  });

  it("survives broken or unavailable storage", () => {
    const list = incompatiblePlugins(manifests, ["templater"], "1.12.7");
    expect(takeUnreported(list, "1.12.7", memoryStorage({ "vitreus:plugin-compat-shown": "{bad" }))).toHaveLength(1);
    const full = { getItem: () => null, setItem: () => { throw new Error("full"); } };
    expect(takeUnreported(list, "1.12.7", full)).toHaveLength(1);
  });

  it("shows one notice after layout is ready, using the running Obsidian version", () => {
    notices.length = 0;
    let ready;
    const app = {
      workspace: { onLayoutReady: (fn) => { ready = fn; } },
      plugins: { manifests, enabledPlugins: new Set(["templater", "future", "dataview"]) },
    };
    const storage = memoryStorage();
    initPluginCompatNotice(app, { storage });
    expect(notices).toHaveLength(0);
    ready();
    expect(notices).toHaveLength(1);
    expect(notices[0].text).toContain("Templater");
    expect(notices[0].text).toContain("Future");
    expect(notices[0].timeout).toBeGreaterThanOrEqual(10000);
    initPluginCompatNotice(app, { storage });
    ready();
    expect(notices).toHaveLength(1);
  });

  it("stays quiet when cancelled before layout is ready", () => {
    notices.length = 0;
    let ready;
    const app = {
      workspace: { onLayoutReady: (fn) => { ready = fn; } },
      plugins: { manifests, enabledPlugins: new Set(["templater"]) },
    };
    const stop = initPluginCompatNotice(app, { storage: memoryStorage() });
    stop();
    ready();
    expect(notices).toHaveLength(0);
  });
});
