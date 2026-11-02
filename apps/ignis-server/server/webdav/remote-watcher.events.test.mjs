import { describe, it, expect, vi, afterEach } from "vitest";
import { createRequire } from "module";

const require = createRequire(import.meta.url);
const { watcher } = require("@ignis/server-core");
const { diff, pollOnce, start, stop, stopAll, refresh } = require("./remote-watcher.js");

afterEach(() => { stopAll(); vi.restoreAllMocks(); vi.useRealTimers(); });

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
  it("waits after a slow scan and never overlaps periodic requests", async () => {
    vi.useFakeTimers();
    vi.spyOn(watcher, "hasListeners").mockReturnValue(true);
    let finish;
    const listTree = vi.fn().mockResolvedValueOnce({ tree: {} }).mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    await start("slow", { listTree });
    await vi.advanceTimersByTimeAsync(10000);
    expect(listTree).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60000);
    expect(listTree).toHaveBeenCalledTimes(2);
    finish({ tree: {} });
    await vi.advanceTimersByTimeAsync(0);
    // An unchanged scan doubles the wait (10s -> 20s).
    await vi.advanceTimersByTimeAsync(19999);
    expect(listTree).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(listTree).toHaveBeenCalledTimes(3);
    stop("slow");
    finish({ tree: {} });
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });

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

describe("confirmed remote listings preserve delete and recreate semantics", () => {
  it("delivers a deletion and a later same-name recreation without hiding it", async () => {
    vi.spyOn(watcher, "hasListeners").mockReturnValue(true);
    const emit = vi.spyOn(watcher, "emitEvent").mockReturnValue(true);
    let tree = {};
    const entry = {
      snapshot: new Map([["note.md", { type: "file", size: 1, mtime: 1, ctime: 1 }]]),
      backend: { listTree: async () => ({ tree }) },
    };
    expect((await pollOnce("recreate", entry)).events).toBe(1);
    expect(entry.snapshot.has("note.md")).toBe(false);
    tree = { "note.md": { type: "file", size: 7, mtime: 10, ctime: 10 } };
    expect((await pollOnce("recreate", entry)).events).toBe(1);
    expect(emit.mock.calls.map((c) => [c[1].type, c[1].path])).toEqual([
      ["deleted", "note.md"], ["created", "note.md"],
    ]);
    expect(entry.snapshot.get("note.md").size).toBe(7);
  });
});
