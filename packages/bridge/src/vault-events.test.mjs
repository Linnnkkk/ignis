// Regression for "a change arrived but the UI never moved": the shim caches were
// updated, yet nothing triggered Obsidian's vault events, so the file explorer
// and open editors stayed stale until the vault was reopened.
import { describe, it, expect, vi } from "vitest";

const TFile = class { constructor() { this.path = ""; this.name = ""; } };
const TFolder = class { constructor() { this.path = ""; this.name = ""; this.children = []; } };

vi.mock("obsidian", () => ({ TFile, TFolder }));

// Node has no DOM: a minimal window carrying CustomEvent listeners is enough.
const listeners = new Set();
globalThis.window = {
  addEventListener: (type, fn) => listeners.add(fn),
  removeEventListener: (type, fn) => listeners.delete(fn),
  dispatchEvent: (event) => { for (const fn of listeners) fn(event); return true; },
};

const { installVaultEvents } = await import("./vault-events.js");

function makeApp(existing = {}) {
  const triggered = [];
  return {
    triggered,
    vault: {
      getAbstractFileByPath: (p) => existing[p] || null,
      trigger: (type, file) => triggered.push({ type, path: file?.path }),
    },
  };
}

function emit(detail) {
  window.dispatchEvent({ type: "ignis:fs-event", detail });
}

describe("host UI follows applied file changes", () => {
  it("reports an external delete with the node Obsidian still indexes", () => {
    const stale = { path: "notes/a.md" };
    const app = makeApp({ "notes/a.md": stale });
    const off = installVaultEvents(app);
    emit({ type: "deleted", path: "notes/a.md" });
    expect(app.triggered).toEqual([{ type: "delete", path: "notes/a.md" }]);
    off();
  });

  it("reports an external edit so the open note reloads", () => {
    const app = makeApp({ "notes/a.md": { path: "notes/a.md" } });
    const off = installVaultEvents(app);
    emit({ type: "modified", path: "notes/a.md" });
    expect(app.triggered).toEqual([{ type: "modify", path: "notes/a.md" }]);
    off();
  });

  it("creates TFile and TFolder instances for entries Obsidian does not know yet", () => {
    const app = makeApp();
    const off = installVaultEvents(app);
    emit({ type: "created", path: "new/note.md" });
    emit({ type: "folder-created", path: "new" });
    expect(app.triggered).toEqual([
      { type: "create", path: "new/note.md" },
      { type: "create", path: "new" },
    ]);
    off();
  });

  it("stops listening after unload so a closed vault gets no events", () => {
    const app = makeApp({ "a.md": { path: "a.md" } });
    const off = installVaultEvents(app);
    off();
    emit({ type: "modified", path: "a.md" });
    expect(app.triggered).toEqual([]);
  });
});
