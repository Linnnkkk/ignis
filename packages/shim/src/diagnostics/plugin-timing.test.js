import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { installPluginTimingDiagnostics, summarize } from "./plugin-timing.js";

// Minimal browser globals: only what the diagnostic touches.
let appended;
beforeEach(() => {
  appended = [];
  globalThis.window = globalThis;
  const store = new Map();
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) };
  globalThis.document = {
    createElement: () => ({ setAttribute() {}, addEventListener() {}, remove() {}, textContent: "" }),
    body: { appendChild: (el) => appended.push(el) },
  };
});
afterEach(() => {
  delete globalThis.app;
  delete globalThis.document;
  delete globalThis.localStorage;
  delete globalThis.window;
  vi.useRealTimers();
});

function fakeApp() {
  let layoutCb = null;
  const app = {
    vault: { adapter: {
      _tail: Promise.resolve(),
      queue(task) { const run = this._tail.then(() => task()); this._tail = run.catch(() => {}); return run; },
      fsPromises: { readFile: (p, delay = 0) => new Promise((r) => setTimeout(() => r("x".repeat(2048)), delay)) },
      listeners: [],
      trigger(name, path) { for (const fn of this.listeners) fn(name, path); },
      read(p, delay = 0) { return this.queue(() => this.fsPromises.readFile(p, delay).then((t) => { this.trigger("raw", p); return t; })); },
    } },
    workspace: { onLayoutReady: (cb) => { layoutCb = cb; } },
    plugins: {
      plugins: {},
      async loadPlugin(id) {
        const code = await app.vault.adapter.read(`.obsidian/plugins/${id}/main.js`);
        const factory = window.eval("(function anonymous(require,module,exports){module.exports=" + JSON.stringify(id) + "\n})\n//# sourceURL=plugin:" + encodeURIComponent(id) + "\n");
        const mod = { exports: {} };
        factory(() => null, mod, mod.exports);
        if (id === "bad") throw new Error("boom");
        if (id === "slowio") await app.vault.adapter.read("notes/big.md", 150);
        if (id === "busy") { const end = performance.now() + 200; while (performance.now() < end) {} }
        await new Promise((r) => setTimeout(r, 30));
        this.plugins[id] = { id: mod.exports, len: code.length };
        return this.plugins[id];
      },
    },
  };
  return { app, ready: () => layoutCb && layoutCb() };
}

describe("plugin timing diagnostics", () => {
  it("times each plugin without changing results and reports on layout ready", async () => {
    installPluginTimingDiagnostics();
    const { app, ready } = fakeApp();
    app.vault.adapter.listeners.push((name, path) => {
      if (path === "notes/big.md") { const end = performance.now() + 40; while (performance.now() < end) {} }
    });
    window.app = app;
    expect(window.app).toBe(app);
    const a = await app.plugins.loadPlugin("alpha");
    expect(a.id).toBe("alpha");
    await expect(app.plugins.loadPlugin("bad")).rejects.toThrow("boom");
    await app.plugins.loadPlugin("slowio");
    await app.plugins.loadPlugin("busy");
    ready();
    await new Promise((r) => setTimeout(r, 600));
    const saved = JSON.parse(localStorage.getItem("vt-plugin-timing"));
    expect(saved.summary.plugins).toBe(4);
    expect(saved.slowQueue[0]).toMatchObject({ op: "read notes/big.md", plugin: "slowio" });
    expect(saved.slowQueue[0].ms).toBeGreaterThanOrEqual(140);
    expect(saved.slowFs[0]).toMatchObject({ op: "readFile", path: "notes/big.md" });
    expect(saved.slowTrigger[0]).toMatchObject({ op: "raw", path: "notes/big.md" });
    expect(saved.slowIo[0]).toMatchObject({ op: "read", path: "notes/big.md", plugin: "slowio" });
    expect(saved.summary.slowest.find((r) => r.id === "slowio").io).toBeGreaterThanOrEqual(140);
    expect(saved.summary.slowest.find((r) => r.id === "busy").blocked).toBeGreaterThanOrEqual(120);
    expect(saved.summary.slowest.find((r) => r.id === "alpha").blocked).toBeLessThan(60);
    const alpha = saved.summary.slowest.find((r) => r.id === "alpha");
    expect(alpha.kb).toBe(2);
    expect(alpha.total).toBeGreaterThanOrEqual(alpha.read);
    expect(saved.summary.slowest.find((r) => r.id === "bad").failed).toBe(true);
    expect(appended[0].textContent).toContain("插件加载诊断");
    expect(appended[0].textContent).toContain("alpha");
    // Non-plugin eval is untouched and the original eval is restored afterwards.
    expect(window.eval("1+1")).toBe(2);
  });

  it("summarize splits load time and sorts slowest first", () => {
    const s = summarize({
      a: { id: "a", start: 0, end: 100, readMs: 10, evalMs: 5, execMs: 25 },
      b: { id: "b", start: 100, end: 400, readMs: 1, evalMs: 1, execMs: 8 },
    }, { start: 0, end: 400 });
    expect(s.slowest.map((r) => r.id)).toEqual(["b", "a"]);
    expect(s.slowest[1].load).toBe(60);
    expect(s.phaseMs).toBe(400);
  });
});
