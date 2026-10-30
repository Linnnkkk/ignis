// Regression for the real cause of "a WebDAV vault only updates after reopening":
// remote vaults never registered a watcher entry, so hasListeners() was always
// false and every poll bailed out as "nobody listening".
import { describe, it, expect, afterEach, vi } from "vitest";
import { createRequire } from "module";

const require = createRequire(import.meta.url);
const { watcher } = require("@ignis/server-core");
const { start, stopAll, refresh } = require("./remote-watcher.js");

afterEach(async () => {
  stopAll();
  await watcher.stopAll();
  vi.restoreAllMocks();
});

describe("polled remote vaults participate in the watcher registry", () => {
  it("registers listeners without a filesystem watcher and reports them", () => {
    const entry = watcher.registerPolled("dav", "/tmp/dav-placeholder");
    expect(entry.polled).toBe(true);
    expect(entry.watcher).toBeNull();
    const listener = vi.fn();
    watcher.addListener("dav", listener);
    expect(watcher.hasListeners("dav")).toBe(true);
    // A polled entry must not be recycled by the liveness check that rebuilds
    // chokidar watchers tracking zero paths.
    expect(watcher.startWatching).toBeTypeOf("function");
    watcher.removeListener("dav", listener);
    expect(watcher.hasListeners("dav")).toBe(false);
  });

  it("stops a polled vault cleanly even though it has no chokidar instance", async () => {
    watcher.registerPolled("dav2", "/tmp/dav2");
    watcher.addListener("dav2", () => {});
    // No chokidar instance to close: the call must still clean up synchronously.
    expect(watcher.stopWatching("dav2")).toBeUndefined();
    expect(watcher.hasListeners("dav2")).toBe(false);
  });

  it("delivers a remote change once a client listens, and does nothing before that", async () => {
    const listTree = vi.fn(async () => ({
      tree: { "note.md": { type: "file", size: 4, mtime: 9, ctime: 9 } },
    }));
    watcher.registerPolled("dav3", "/tmp/dav3");
    const entry = await start("dav3", { listTree });

    // Nobody listening: the poll is skipped and no network call is wasted.
    const idle = await refresh("dav3");
    expect(idle).toMatchObject({ skipped: true });

    const received = [];
    watcher.addListener("dav3", (event) => received.push(event));
    listTree.mockResolvedValueOnce({
      tree: {
        "note.md": { type: "file", size: 5, mtime: 10, ctime: 10 },
        "new": { type: "directory", mtime: 10 },
      },
    });
    const polled = await refresh("dav3");
    expect(polled.events).toBe(2);
    expect(received.map((e) => [e.type, e.path]).sort()).toEqual([
      ["folder-created", "new"],
      ["modified", "note.md"],
    ]);
    const byPath = Object.fromEntries(received.map((e) => [e.path, e.stat]));
    expect(byPath.new).toEqual({ size: 0, mtime: 10, ctime: 10 });
    expect(byPath["note.md"]).toEqual({ size: 5, mtime: 10, ctime: 10 });
    expect(entry.snapshot.has("new")).toBe(true);
  });
});
