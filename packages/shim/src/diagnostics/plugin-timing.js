// Diagnostic: per community plugin startup cost, shown on screen once the
// workspace is ready so it can be reported without a debugger attached.
//
// Obsidian enables community plugins one after another while the splash shows
// "Loading plugins...". For each plugin loadPlugin() reads main.js, evaluates it
// through window.eval, runs the module body, then awaits plugin.load() (onload)
// and loadCSS(). Phases measured:
//   read  adapter.read of main.js
//   eval  window.eval of the wrapper (parse of the outer script)
//   exec  running the module body (includes compiling the bundle)
//   load  everything after the module body: constructor, onload, CSS
//
// Nothing is changed in how plugins load; only timestamps are taken.

const STORAGE_KEY = "vt-plugin-timing";
const WRAPPER_PREFIX = "(function anonymous(require,module,exports){";
const SOURCE_URL = /\/\/# sourceURL=plugin:([^\n]+)\n?$/;

function now() {
  return performance.now();
}

export function summarize(records, phase) {
  const list = Object.values(records)
    .filter((r) => r.end !== undefined)
    .map((r) => {
      const total = r.end - r.start;
      const read = r.readMs || 0;
      const evalMs = r.evalMs || 0;
      const exec = r.execMs || 0;
      return {
        id: r.id,
        total: Math.round(total),
        read: Math.round(read),
        eval: Math.round(evalMs),
        exec: Math.round(exec),
        load: Math.round(Math.max(0, total - read - evalMs - exec)),
        kb: r.kb || 0,
        failed: Boolean(r.failed),
      };
    })
    .sort((a, b) => b.total - a.total);
  const sum = (key) => list.reduce((acc, r) => acc + r[key], 0);
  return {
    plugins: list.length,
    phaseMs: phase ? Math.round(phase.end - phase.start) : null,
    totals: { read: sum("read"), eval: sum("eval"), exec: sum("exec"), load: sum("load") },
    slowest: list,
  };
}

function showSummary(summary, boot) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ at: Date.now(), summary, boot }));
  } catch {}
  console.info("[vt-diag] plugin timing", JSON.stringify({ summary, boot }));

  const box = document.createElement("div");
  box.setAttribute("style", [
    "position:fixed", "left:8px", "right:8px", "bottom:8px", "z-index:2147483647",
    "background:rgba(20,20,28,.92)", "color:#fff", "font:12px/1.45 monospace",
    "padding:10px 12px", "border-radius:10px", "white-space:pre", "overflow:auto",
    "max-height:60vh",
  ].join(";"));
  const t = summary.totals;
  const lines = [
    `插件加载诊断（点此关闭）  共 ${summary.plugins} 个  阶段 ${summary.phaseMs} ms`,
    `合计 读${t.read} eval${t.eval} 执行${t.exec} onload${t.load} ms`,
    boot ? `启动 bootstrap${Math.round(boot.bootstrapMs || 0)} 预取${Math.round(boot.priorityReadyMs || 0)} 脚本${Math.round(boot.scriptStartMs || 0)} ms` : "",
    "插件            总  读 eval 执行 onload  KB",
    ...summary.slowest.slice(0, 12).map((r) =>
      `${r.id.slice(0, 14).padEnd(14)} ${String(r.total).padStart(5)} ${String(r.read).padStart(3)} ${String(r.eval).padStart(4)} ${String(r.exec).padStart(4)} ${String(r.load).padStart(6)} ${String(r.kb).padStart(5)}${r.failed ? " 失败" : ""}`),
  ].filter(Boolean);
  box.textContent = lines.join("\n");
  box.addEventListener("click", () => box.remove());
  document.body.appendChild(box);
}

function instrument(app) {
  const plugins = app && app.plugins;
  if (!plugins || plugins.__vtTimed || typeof plugins.loadPlugin !== "function") return false;
  plugins.__vtTimed = true;

  const records = {};
  const phase = { start: undefined, end: undefined };
  let current = null;

  const adapter = app.vault && app.vault.adapter;
  if (adapter && typeof adapter.read === "function") {
    const read = adapter.read;
    adapter.read = function timedRead(path, ...rest) {
      const rec = current;
      if (!rec || !/\/main\.js$/.test(String(path)) || rec.readMs !== undefined) return read.call(this, path, ...rest);
      const t0 = now();
      return read.call(this, path, ...rest).then((text) => {
        rec.readMs = now() - t0;
        rec.kb = Math.round((text ? text.length : 0) / 1024);
        return text;
      });
    };
  }

  const originalEval = window.eval;
  window.eval = function timedEval(source) {
    if (typeof source !== "string" || !source.startsWith(WRAPPER_PREFIX)) return originalEval(source);
    const match = SOURCE_URL.exec(source);
    const rec = match ? records[decodeURIComponent(match[1])] : null;
    const t0 = now();
    // Indirect call keeps global scope, exactly like Obsidian's window.eval.
    const fn = originalEval(source);
    if (!rec || typeof fn !== "function") return fn;
    rec.evalMs = now() - t0;
    return function timedModule(...args) {
      const t1 = now();
      try {
        return fn.apply(this, args);
      } finally {
        rec.execMs = now() - t1;
      }
    };
  };

  const loadPlugin = plugins.loadPlugin;
  plugins.loadPlugin = function timedLoadPlugin(id, ...rest) {
    if (this.plugins && this.plugins[id]) return loadPlugin.call(this, id, ...rest);
    const rec = records[id] = { id, start: now() };
    if (phase.start === undefined) phase.start = rec.start;
    current = rec;
    const done = (failed) => {
      rec.end = now();
      rec.failed = failed;
      phase.end = rec.end;
      if (current === rec) current = null;
    };
    return Promise.resolve(loadPlugin.call(this, id, ...rest)).then(
      (value) => { done(false); return value; },
      (error) => { done(true); throw error; },
    );
  };

  const report = () => {
    window.eval = originalEval;
    showSummary(summarize(records, phase), window.__ignisBootStats);
  };
  const workspace = app.workspace;
  if (workspace && typeof workspace.onLayoutReady === "function") {
    workspace.onLayoutReady(() => setTimeout(report, 500));
  }
  return true;
}

export function installPluginTimingDiagnostics() {
  if (typeof window === "undefined") return;
  const existing = Object.getOwnPropertyDescriptor(window, "app");
  if (existing && !existing.configurable) return;
  let value = existing ? existing.value : undefined;
  Object.defineProperty(window, "app", {
    configurable: true,
    enumerable: true,
    get() {
      return value;
    },
    set(next) {
      value = next;
      try {
        if (!instrument(next)) {
          // Managers are created in the constructor; retry once if not yet present.
          setTimeout(() => instrument(next), 0);
        }
      } catch (e) {
        console.warn("[vt-diag] plugin timing unavailable:", e && e.message);
      }
    },
  });
}
