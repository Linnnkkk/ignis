import { describe, it, expect, vi, afterEach } from "vitest";
import { createRequire } from "module";

const require = createRequire(import.meta.url);
const { watcher } = require("@ignis/server-core");
const { diff, pollOnce, start, stop, stopAll, refresh } = require("./remote-watcher.js");

afterEach(() => { stopAll(); vi.restoreAllMocks(); });

describe("remote changes use the watcher event contract the client applies", () => {
  it("sends a new directory as folder-created with nested stat, not as a file", () => {
    const events = diff(new Map(), new Map([["dir", { type: "directory", mtime: 7 }]]));
    expect(events).toEqual([{ type: "folder-created", path: "dir", stat: { size: 0, mtime: 7, ctime: 7 } }]);
  });

  it("sends a new file with the timestamps nested under stat", () => {
    const events = diff(new Map(), new Map([["a.md", { type: "file", size: 12, mtime: 5, ctime: 6 }]]));
    expect(events).toEqual([{ type: "created", path: "a.md", stat: { size: 12, mtime: 5, ctime: 6 } }]);
  });

  it("reports a file-to-directory replacement as delete then the correct creation", () => {
    const events = diff(
      new Map([["path", { type: "file", size: 0, mtime: 1 }]]),
      new Map([["path", { type: "directory", mtime: 1 }]]),
    );
    expect(events.map((e) => e.type)).toEqual(["deleted", "folder-created"]);
  });

  it("reports a directory mtime change as folder-created so the client keeps the directory type", () => {
    const events = diff(
      new Map([["dir", { type: "directory", mtime: 1 }]]),
      new Map([["dir", { type: "directory", mtime: 2 }]]),
    );
    expect(events).toEqual([{ type: "folder-created", path: "dir", stat: { size: 0, mtime: 2, ctime: 2 } }]);
  });

  it("delivers a moved subtree as deletions plus creations that carry stat", async () => {
    vi.spyOn(watcher, "hasListeners").mockReturnValue(true);
    const emit = vi.spyOn(watcher, "emitEvent").mockReturnValue(true);
    const entry = {
      snapshot: new Map([
        ["old", { type: "directory", mtime: 1 }],
        ["old/a.md", { type: "file", size: 3, mtime: 1, ctime: 1 }],
      ]),
      backend: { listTree: async () => ({ tree: {
        new: { type: "directory", mtime: 2 },
        "new/a.md": { type: "file", size: 3, mtime: 2, ctime: 2 },
      } }) },
    };
    expect(await pollOnce("v", entry)).toMatchObject({ events: 4 });
    const events = emit.mock.calls.map((call) => call[1]);
    expect(events.filter((e) => e.type === "deleted").map((e) => e.path).sort()).toEqual(["old", "old/a.md"]);
    for (const created of events.filter((e) => e.type !== "deleted")) {
      expect(created.stat).toBeDefined();
    }
    expect(entry.snapshot.has("new/a.md")).toBe(true);
    expect(entry.snapshot.has("old")).toBe(false);
  });
});

describe("remote refresh after a write", () => {
  it("runs one serialized poll per call so overlapping triggers cannot double-report", async () => {
    vi.spyOn(watcher, "hasListeners").mockReturnValue(true);
    const emit = vi.spyOn(watcher, "emitEvent").mockReturnValue(true);
    const listTree = vi.fn(async () => ({ tree: { "a.md": { type: "file", size: 1, mtime: 1 } } }));
    const entry = await start("w", { listTree });
    const first = refresh("w");
    const second = refresh("w");
    await Promise.all([first, second]);
    expect(listTree).toHaveBeenCalledTimes(2); // seed + one shared poll
    await refresh("w");
    expect(listTree).toHaveBeenCalledTimes(3);
    expect(emit).not.toHaveBeenCalled(); // unchanged tree reports nothing
    expect(entry.refreshTask).toBeNull();
  });

  it("ignores a refresh for a vault that is not mounted or already stopped", async () => {
    expect(await refresh("missing")).toMatchObject({ skipped: true });
    vi.spyOn(watcher, "hasListeners").mockReturnValue(true);
    await start("s", { listTree: async () => ({ tree: {} }) });
    stop("s");
    expect(await refresh("s")).toMatchObject({ skipped: true });
  });
});

describe("a confirmed delete outranks a stale server listing", () => {
  it("never resurrects a tombstoned path even when the listing still reports it", async () => {
    vi.spyOn(watcher, "hasListeners").mockReturnValue(true);
    const emit = vi.spyOn(watcher, "emitEvent").mockReturnValue(true);
    // Alist keeps returning the deleted file in listings for minutes.
    const entry = {
      snapshot: new Map([["keep.md", { type: "file", size: 1, mtime: 1, ctime: 1 }]]),
      backend: { listTree: async () => ({ tree: {
        "keep.md": { type: "file", size: 1, mtime: 1, ctime: 1 },
        "gone.md": { type: "file", size: 5, mtime: 5, ctime: 5 },
      } }) },
    };
    require("./remote-watcher.js").markDeleted("tomb", ["gone.md"]);
    const result = await pollOnce("tomb", entry);
    expect(result.events).toBe(0);
    expect(emit).not.toHaveBeenCalled();
    expect(entry.snapshot.has("gone.md")).toBe(false);
    // Second poll: baseline is consistent, still nothing.
    expect((await pollOnce("tomb", entry)).events).toBe(0);
  });

  it("still reports an unrelated change while a tombstone is active", async () => {
    vi.spyOn(watcher, "hasListeners").mockReturnValue(true);
    const emit = vi.spyOn(watcher, "emitEvent").mockReturnValue(true);
    const entry = {
      snapshot: new Map([["keep.md", { type: "file", size: 1, mtime: 1, ctime: 1 }]]),
      backend: { listTree: async () => ({ tree: {
        "keep.md": { type: "file", size: 2, mtime: 2, ctime: 2 },
        "gone.md": { type: "file", size: 5, mtime: 5, ctime: 5 },
      } }) },
    };
    require("./remote-watcher.js").markDeleted("tomb2", ["gone.md"]);
    expect((await pollOnce("tomb2", entry)).events).toBe(1);
    expect(emit.mock.calls.map((c) => [c[1].type, c[1].path])).toEqual([["modified", "keep.md"]]);
  });
});
