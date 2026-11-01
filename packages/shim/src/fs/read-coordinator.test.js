import { afterEach, describe, expect, it, vi } from "vitest";
import { ContentCache } from "./content-cache.js";
import { MetadataCache } from "./metadata-cache.js";
import { createFsPromises } from "./promises.js";
import { prefetchVaultContent } from "./indexer-prefetch.js";
import { createReadAhead } from "./read-ahead.js";
import { readCoordinator } from "./read-coordinator.js";

const file = { type: "file", size: 10 };
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function setup(tree) {
  const cache = new ContentCache();
  const metadata = new MetadataCache();
  metadata.populate(tree);
  const transport = { readFile: vi.fn(async () => "own") };
  return { cache, metadata, transport, fs: createFsPromises(metadata, cache, transport) };
}
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("shared path reads", () => {
  it("joins overlapping bulk, readAhead and text/byte demands without window globals", async () => {
    const held = deferred();
    const { cache, metadata, transport, fs } = setup({ "a.md": file, "b.md": file });
    vi.stubGlobal("fetch", vi.fn(() => held.promise));
    const prefetch = prefetchVaultContent("", {}, cache);
    await prefetch.bulk;
    // Explicit vault scope also works without a browser global.
    const bulk = prefetchVaultContent("v", { "a.md": file }, cache);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    const scoped = readCoordinator(cache, "v");
    expect(scoped.pending("/a.md")).not.toBeNull();
    // Normal reads use the current vault (empty in this node-only environment).
    const ahead = createReadAhead(metadata, cache);
    ahead.fetchAround("b.md");
    const text = fs.readFile("a.md", "utf8");
    const bytes = fs.readFile("a.md");
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    held.resolve({ ok: true, json: async () => ({ files: { "a.md": "hello" } }) });
    await expect(text).resolves.toBe("hello");
    expect(await bytes).toEqual(new TextEncoder().encode("hello"));
    await bulk.bulk;
    expect(transport.readFile).not.toHaveBeenCalled();
    expect(JSON.parse(fetch.mock.calls[0][1].body).background).toBe(true);
  });

  it("merges bulk and foreground in the same vault/cache", async () => {
    vi.stubGlobal("window", { __currentVaultId: "v" });
    const held = deferred();
    vi.stubGlobal("fetch", vi.fn(() => held.promise));
    const { cache, transport, fs } = setup({ "a.md": file });
    const bulk = prefetchVaultContent("v", { "a.md": file }, cache);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    const read = fs.readFile("a.md", "utf8");
    held.resolve({ ok: true, json: async () => ({ files: { "a.md": "bulk" } }) });
    await expect(read).resolves.toBe("bulk");
    await bulk.bulk;
    expect(transport.readFile).not.toHaveBeenCalled();
  });

  it("clears failed normal reads for a later retry and preserves arbitrary bytes", async () => {
    const { transport, fs } = setup({ "a.bin": file });
    const data = new Uint8Array([0, 255, 128, 1]);
    transport.readFile.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(data);
    await expect(fs.readFile("a.bin")).rejects.toThrow("offline");
    await expect(fs.readFile("a.bin")).resolves.toEqual(data);
    expect(transport.readFile).toHaveBeenCalledTimes(2);
  });

  it("does not join a request preceding a local write/invalidation", async () => {
    const { cache, transport, fs } = setup({ "a.bin": file });
    const old = deferred();
    transport.readFile.mockReturnValueOnce(old.promise).mockResolvedValueOnce("fresh");
    const before = fs.readFile("a.bin", "utf8");
    cache.set("a.bin", "local");
    await expect(fs.readFile("a.bin", "utf8")).resolves.toBe("local");
    cache.invalidate("a.bin");
    await expect(fs.readFile("a.bin", "utf8")).resolves.toBe("fresh");
    old.resolve("stale");
    await before;
    expect(cache.get("a.bin")).toBe("fresh");
    expect(transport.readFile).toHaveBeenCalledTimes(2);
  });

  it("resolves a demanded readAhead file before a slow neighbour", async () => {
    const holds = new Map();
    vi.stubGlobal("fetch", vi.fn((url, init) => {
      const path = JSON.parse(init.body).paths[0];
      const held = deferred();
      holds.set(path, held);
      return held.promise;
    }));
    const { metadata, cache, transport, fs } = setup({ "miss.md": file, "slow.md": file, "fast.md": file });
    createReadAhead(metadata, cache).fetchAround("miss.md");
    await vi.waitFor(() => expect(holds.size).toBe(2));
    const fast = fs.readFile("fast.md", "utf8");
    holds.get("fast.md").resolve({ ok: true, json: async () => ({ files: { "fast.md": "fast" } }) });
    await expect(fast).resolves.toBe("fast");
    expect(transport.readFile).not.toHaveBeenCalled();
    holds.get("slow.md").resolve({ ok: true, json: async () => ({ files: { "slow.md": "slow" } }) });
    await readCoordinator(cache).pending("slow.md");
  });

  it("isolates cache and vault scopes and limits shared background admission to four", async () => {
    const cache = new ContentCache();
    const a = readCoordinator(cache, "a");
    const b = readCoordinator(cache, "b");
    expect(a.claim("x").owner).toBe(true);
    expect(a.claim("/x").owner).toBe(false);
    expect(b.claim("x").owner).toBe(true);
    expect(readCoordinator(new ContentCache(), "a").claim("x").owner).toBe(true);
    let active = 0, max = 0;
    const held = deferred();
    const tasks = Array.from({ length: 8 }, () => a.background(1, async () => {
      max = Math.max(max, ++active);
      await held.promise;
      active--;
    }));
    await Promise.resolve();
    expect(active).toBe(4);
    held.resolve();
    await Promise.all(tasks);
    expect(max).toBe(4);
  });
});
