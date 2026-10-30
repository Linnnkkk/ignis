// Contract test: the exact events remote-watcher emits must be applied by the
// real client-side handler, otherwise a remote change never reaches the open
// vault. Regression for: directory sent as "created", timestamps left at the
// top level, so new and moved entries were silently dropped from the cache.
import { describe, it, expect, vi } from "vitest";
import { createWatcherClient } from "./watcher-client.js";
import { MetadataCache } from "./metadata-cache.js";

function makeClient() {
  const metadataCache = new MetadataCache();
  const contentCache = { invalidate: vi.fn(), set: vi.fn(), delete: vi.fn(), get: () => null };
  const fsWatch = { _dispatch: vi.fn() };
  const handlers = new Map();
  const wsClient = {
    subscribe: vi.fn((name, fn) => handlers.set(name, fn)),
    onOpen: vi.fn(),
    channel: vi.fn(() => ({ subscribe: vi.fn(), send: vi.fn() })),
  };
  createWatcherClient(metadataCache, contentCache, fsWatch, wsClient, { fetchTree: vi.fn() });
  return { metadataCache, fsWatch, handlers };
}

// Mirrors remote-watcher's diff output for "old/a.md moved to new/a.md".
const moveEvents = [
  { type: "folder-created", path: "new", stat: { size: 0, mtime: 2, ctime: 2 } },
  { type: "created", path: "new/a.md", stat: { size: 3, mtime: 2, ctime: 2 } },
  { type: "deleted", path: "old/a.md" },
  { type: "deleted", path: "old" },
];

describe("remote watcher events reach the open vault", () => {
  it("applies a moved subtree: new directory and file are cached, old ones removed", () => {
    const { metadataCache, fsWatch, handlers } = makeClient();
    metadataCache.set("old", { type: "directory" });
    metadataCache.set("old/a.md", { type: "file", size: 3, mtime: 1, ctime: 1 });

    for (const event of moveEvents) handlers.get(event.type)(event);

    expect(metadataCache.get("new")).toMatchObject({ type: "directory" });
    expect(metadataCache.get("new/a.md")).toMatchObject({ type: "file", size: 3, mtime: 2 });
    expect(metadataCache.has("old")).toBe(false);
    expect(metadataCache.has("old/a.md")).toBe(false);
    expect(fsWatch._dispatch.mock.calls.map((call) => call.join(":")))
      .toEqual(["folder-created:new", "created:new/a.md", "deleted:old/a.md", "deleted:old"]);
  });

  it("lets an externally created file appear with its size and mtime", () => {
    const { metadataCache, fsWatch, handlers } = makeClient();
    handlers.get("created")({ type: "created", path: "note.md", stat: { size: 9, mtime: 4, ctime: 4 } });
    expect(metadataCache.get("note.md")).toMatchObject({ type: "file", size: 9, mtime: 4 });
    expect(fsWatch._dispatch).toHaveBeenCalledWith("created", "note.md");
  });

  it("lets an externally deleted file disappear from the cache and the tree", () => {
    const { metadataCache, fsWatch, handlers } = makeClient();
    metadataCache.set("gone.md", { type: "file", size: 1, mtime: 1, ctime: 1 });
    handlers.get("deleted")({ type: "deleted", path: "gone.md" });
    expect(metadataCache.has("gone.md")).toBe(false);
    expect(fsWatch._dispatch).toHaveBeenCalledWith("deleted", "gone.md");
  });

  it("would still drop a top-level stat, which is why the server must nest it", () => {
    const { metadataCache, handlers } = makeClient();
    handlers.get("created")({ type: "created", path: "legacy.md", size: 9, mtime: 4, ctime: 4 });
    expect(metadataCache.has("legacy.md")).toBe(false);
  });
});
