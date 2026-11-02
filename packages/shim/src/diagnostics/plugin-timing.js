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
// Also per plugin window: main-thread blocking (heartbeat lateness), time in
// vault adapter calls, slow individual adapter calls, and synchronous XHR reads.
// A plugin's wall time includes other work that runs while its onload awaits,
// so these columns tell waiting apart from CPU.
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
        blocked: Math.round(r.blockedMs || 0),
        io: Math.round(r.ioMs || 0),
        sync: r.syncCount || 0,
        syncMs: Math.round(r.syncMs || 0),
        kb: r.kb || 0,
        failed: Boolean(r.failed),
      };
    })
    .sort((a, b) => b.total - a.total);
  const sum = (key) => list.reduce((acc, r) => acc + r[key], 0);
  return {
    plugins: list.length,
    phaseMs: phase ? Math.round(phase.end - phase.start) : null,
    totals: { read: sum("read"), eval: sum("eval"), exec: sum("exec"), load: sum("load"),
      blocked: sum("blocked"), io: sum("io"), sync: sum("sync"), syncMs: sum("syncMs") },
    slowest: list,
  };
}

function showSummary(summary, boot, slowIo, inner = { slowQueue: [], slowFs: [], slowTrigger: [] }) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ at: Date.now(), summary, boot, slowIo, ...inner }));
  } catch {}
  console.info("[vt-diag] plugin timing", JSON.stringify({ summary, boot, slowIo, ...inner }));
  const count = (list) => list.length;
  const total = (list) => list.reduce((a, e) => a + e.ms, 0);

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
    `合计 编译${t.eval + t.exec} onload${t.load} 卡顿${t.blocked} IO${t.io} 同步读${t.sync}次/${t.syncMs}ms`,
    boot ? `启动 bootstrap${Math.round(boot.bootstrapMs || 0)} 预取${Math.round(boot.priorityReadyMs || 0)} 脚本${Math.round(boot.scriptStartMs || 0)} ms` : "",
    "插件            总  编译 onload 卡顿   IO 同步读",
    ...summary.slowest.slice(0, 5).map((r) =>
      `${r.id.slice(0, 14).padEnd(14)} ${String(r.total).padStart(5)} ${String(r.eval + r.exec).padStart(5)} ${String(r.load).padStart(6)} ${String(r.blocked).padStart(4)} ${String(r.io).padStart(4)} ${r.sync}/${r.syncMs}${r.failed ? " 失败" : ""}`),
    `队列任务>50ms ${count(inner.slowQueue)}个/${total(inner.slowQueue)}ms  fs>30ms ${count(inner.slowFs)}个/${total(inner.slowFs)}ms  事件>20ms ${count(inner.slowTrigger)}个/${total(inner.slowTrigger)}ms`,
    "队列（实际执行）：",
    ...inner.slowQueue.slice(0, 5).map((e) => `${String(e.ms).padStart(5)} ${e.op.slice(-34)}`),
    "fs：",
    ...inner.slowFs.slice(0, 4).map((e) => `${String(e.ms).padStart(5)} ${e.op} ${e.path.slice(-30)}`),
    "事件：",
    ...inner.slowTrigger.slice(0, 3).map((e) => `${String(e.ms).padStart(5)} ${e.op} ${e.path.slice(-30)}`),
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

  const slowIo = [];
  // Obsidian's FileSystemAdapter runs every operation through one serial
  // queue. Record each queued task's own run time (excluding the wait), the
  // underlying fs calls, and synchronous event handlers fired by the adapter.
  const slowQueue = [];
  const slowFs = [];
  const slowTrigger = [];
  let label = null;
  const active = () => phase.start !== undefined && !phase.reported;
  const adapterRef = app.vault && app.vault.adapter;
  if (adapterRef && typeof adapterRef.queue === "function") {
    const queue = adapterRef.queue;
    adapterRef.queue = function timedQueue(task, ...rest) {
      const tag = label;
      if (!active() || typeof task !== "function") return queue.call(this, task, ...rest);
      return queue.call(this, function timedTask(...args) {
        const t0 = now();
        const settle = (v) => {
          const ms = now() - t0;
          if (ms > 50) slowQueue.push({ op: tag || "?", ms: Math.round(ms), plugin: current ? current.id : null });
          return v;
        };
        let out;
        try {
          out = task.apply(this, args);
        } catch (e) {
          settle();
          throw e;
        }
        return out && typeof out.then === "function" ? out.then(settle, (e) => { settle(); throw e; }) : settle(out);
      }, ...rest);
    };
  }
  const fsLayer = adapterRef && (adapterRef.fsPromises || null);
  if (fsLayer) {
    const wrapped = Object.create(fsLayer);
    for (const name of ["readFile", "writeFile", "stat", "lstat", "readdir", "access", "utimes", "mkdir", "rename", "unlink", "rm", "rmdir", "copyFile", "appendFile"]) {
      if (typeof fsLayer[name] !== "function") continue;
      wrapped[name] = function timedFs(path, ...rest) {
        if (!active()) return fsLayer[name](path, ...rest);
        const t0 = now();
        const settle = () => {
          const ms = now() - t0;
          if (ms > 30) slowFs.push({ op: name, path: String(path).slice(-48), ms: Math.round(ms) });
        };
        const out = fsLayer[name](path, ...rest);
        if (out && typeof out.then === "function") out.then(settle, settle);
        else settle();
        return out;
      };
    }
    try { adapterRef.fsPromises = wrapped; } catch {}
  }
  if (adapterRef && typeof adapterRef.trigger === "function") {
    const trigger = adapterRef.trigger;
    adapterRef.trigger = function timedTrigger(name, ...args) {
      if (!active()) return trigger.call(this, name, ...args);
      const t0 = now();
      try {
        return trigger.call(this, name, ...args);
      } finally {
        const ms = now() - t0;
        if (ms > 20) slowTrigger.push({ op: name, path: String(args[0] || "").slice(-40), ms: Math.round(ms) });
      }
    };
  }
  const adapter = adapterRef;
  if (adapter) {
    for (const op of ["read", "readBinary", "write", "writeBinary", "exists", "stat", "list", "mkdir", "remove", "process"]) {
      const original = adapter[op];
      if (typeof original !== "function") continue;
      adapter[op] = function timedAdapter(path, ...rest) {
        const rec = current;
        const reporting = phase.start !== undefined && !phase.reported;
        const t0 = now();
        let result;
        label = op + " " + String(path).slice(-40);
        try {
          result = original.call(this, path, ...rest);
        } finally {
          label = null;
        }
        if (!reporting) return result;
        const finish = (value) => {
          const ms = now() - t0;
          if (rec) {
            rec.ioMs = (rec.ioMs || 0) + ms;
            if (op === "read" && /\/main\.js$/.test(String(path)) && rec.readMs === undefined) {
              rec.readMs = ms;
              rec.kb = Math.round((typeof value === "string" ? value.length : 0) / 1024);
            }
          }
          if (ms > 100) slowIo.push({ op, path: String(path), ms: Math.round(ms), plugin: rec ? rec.id : null });
          return value;
        };
        return result && typeof result.then === "function"
          ? result.then(finish, (e) => { finish(); throw e; })
          : finish(result);
      };
    }
  }

  // Heartbeat: lateness beyond the period is time the main thread was busy.
  const PERIOD = 20;
  let beat = null;
  let last = 0;
  const startBeat = () => {
    if (beat) return;
    last = now();
    beat = setInterval(() => {
      const t = now();
      const late = t - last - PERIOD;
      last = t;
      if (late > 30 && current) current.blockedMs = (current.blockedMs || 0) + late;
    }, PERIOD);
  };
  const syncStats = () => window.__ignisSyncReadStats || { count: 0, totalMs: 0 };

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
    startBeat();
    const sync0 = { ...syncStats() };
    current = rec;
    const done = (failed) => {
      rec.end = now();
      rec.failed = failed;
      const sync1 = syncStats();
      rec.syncCount = (sync1.count || 0) - (sync0.count || 0);
      rec.syncMs = (sync1.totalMs || 0) - (sync0.totalMs || 0);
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
    phase.reported = true;
    clearInterval(beat);
    for (const list of [slowIo, slowQueue, slowFs, slowTrigger]) list.sort((a, b) => b.ms - a.ms);
    showSummary(summarize(records, phase), window.__ignisBootStats, slowIo, { slowQueue, slowFs, slowTrigger });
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
