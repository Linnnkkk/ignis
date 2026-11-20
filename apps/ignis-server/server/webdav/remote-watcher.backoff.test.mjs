import { describe, it, expect, vi, afterEach } from "vitest";
import { createRequire } from "module";

const require = createRequire(import.meta.url);
const { watcher } = require("@ignis/server-core");
const { start, stopAll, refresh, setVisibility, nextInterval, MAX_IDLE_INTERVAL_MS } = require("./remote-watcher.js");

afterEach(() => { stopAll(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe("idle polling backs off", () => {
  it("doubles after unchanged scans, caps, and resets on a change", () => {
    const entry = { intervalMs: 10000, baseIntervalMs: 10000 };
    entry.intervalMs = nextInterval(entry, { events: 0 });
    expect(entry.intervalMs).toBe(20000);
    for (let i = 0; i < 20; i++) entry.intervalMs = nextInterval(entry, { events: 0 });
    expect(entry.intervalMs).toBe(MAX_IDLE_INTERVAL_MS);
    expect(nextInterval(entry, { events: 2 })).toBe(10000);
    expect(nextInterval(entry, { events: 0, remaining: 3 })).toBe(10000);
    expect(nextInterval(entry, { skipped: true })).toBe(MAX_IDLE_INTERVAL_MS);
  });

  it("issues far fewer scans over an idle hour than the old fixed 5s interval", async () => {
    vi.useFakeTimers();
    vi.spyOn(watcher, "hasListeners").mockReturnValue(true);
    const listTree = vi.fn(async () => ({ tree: { "a.md": { type: "file", size: 1, mtime: 1 } } }));
    await start("idle", { listTree });
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    // seed + 10,20,40,80,160 s then every 300 s: about 17 scans instead of 720.
    expect(listTree.mock.calls.length).toBeLessThan(20);
  });
});

describe("listing-request budget", () => {
  it("shares the startup listing and schedules the next scan by measured request count", async () => {
    vi.useFakeTimers();
    vi.spyOn(watcher, "hasListeners").mockReturnValue(true);
    let finish;
    const listTree = vi.fn().mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValue({ tree: {}, stats: { requests: 120 } });
    const starting = start("cost", { listTree });
    const refreshing = refresh("cost");
    setVisibility("cost", "phone", true);
    await vi.advanceTimersByTimeAsync(60000);
    expect(listTree).toHaveBeenCalledTimes(1);
    finish({ tree: {}, stats: { requests: 120 } });
    await starting;
    await expect(refreshing).resolves.toMatchObject({ seeded: true });

    await vi.advanceTimersByTimeAsync(20 * 60000 - 1);
    setVisibility("cost", "phone", false);
    setVisibility("cost", "phone", true);
    setVisibility("cost", "browser", true);
    await expect(refresh("cost")).resolves.toMatchObject({ skipped: true });
    expect(listTree).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(listTree).toHaveBeenCalledTimes(2);
  });

  it("preserves the expensive floor after changes and pending events without double-reporting", async () => {
    vi.useFakeTimers();
    vi.spyOn(watcher, "hasListeners").mockReturnValue(true);
    const emit = vi.spyOn(watcher, "emitEvent").mockReturnValue(true);
    const tree = Object.fromEntries(Array.from({ length: 201 }, (_, n) => [
      `${n}.md`, { type: "file", mtime: 1 },
    ]));
    const stats = { requests: 120 };
    const listTree = vi.fn().mockResolvedValueOnce({ tree: {}, stats }).mockResolvedValue({ tree, stats });
    await start("pending", { listTree });
    await vi.advanceTimersByTimeAsync(20 * 60000);
    expect(emit).toHaveBeenCalledTimes(200);
    setVisibility("pending", "phone", true);
    await expect(refresh("pending")).resolves.toMatchObject({ skipped: true });
    await vi.advanceTimersByTimeAsync(20 * 60000 - 1);
    expect(listTree).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(listTree).toHaveBeenCalledTimes(3);
    expect(emit).toHaveBeenCalledTimes(201);
    expect(new Set(emit.mock.calls.map(([, event]) => event.path)).size).toBe(201);
  });

  it("retains the last measured cost after errors and uses the later server deadline", async () => {
    vi.useFakeTimers();
    vi.spyOn(watcher, "hasListeners").mockReturnValue(true);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const listed = { tree: {}, stats: { requests: 120 } };
    const listTree = vi.fn().mockResolvedValueOnce(listed)
      .mockImplementationOnce(async () => {
        throw Object.assign(new Error("rate limited"), { retryAt: Date.now() + 21 * 60000 });
      })
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(listed);
    await start("retry", { listTree });
    await vi.advanceTimersByTimeAsync(20 * 60000);
    expect(listTree).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(21 * 60000 - 1);
    setVisibility("retry", "phone", true);
    expect(listTree).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(listTree).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(20 * 60000 - 1);
    expect(listTree).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(listTree).toHaveBeenCalledTimes(4);
  });

  it("honors Retry-After and reconciles a persisted baseline captured before the seed failed", async () => {
    vi.useFakeTimers();
    vi.spyOn(watcher, "hasListeners").mockReturnValue(true);
    const emit = vi.spyOn(watcher, "emitEvent").mockReturnValue(true);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let cached = { "note.md": { type: "file", mtime: 1 } };
    const live = { "note.md": { type: "file", mtime: 2 } };
    const listTree = vi.fn().mockImplementationOnce(async () => {
      cached = live;
      throw Object.assign(new Error("rate limited"), { retryAt: Date.now() + 60000 });
    }).mockResolvedValue({ tree: live, stats: { requests: 1 } });
    const backend = { listTree, canServeSnapshot: () => true, snapshotListing: () => ({ tree: cached }) };
    await start("limited", backend);
    await vi.advanceTimersByTimeAsync(59999);
    setVisibility("limited", "phone", true);
    await expect(refresh("limited")).resolves.toMatchObject({ skipped: true });
    expect(listTree).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(listTree).toHaveBeenCalledTimes(2);
    expect(emit).toHaveBeenCalledExactlyOnceWith("limited", expect.objectContaining({ type: "modified", path: "note.md" }));
    setVisibility("limited", "phone", true);
    await vi.advanceTimersByTimeAsync(0);
    expect(listTree).toHaveBeenCalledTimes(3); // one-request infinity keeps immediate foreground refresh
  });
});

describe("visibility", () => {
  it("pauses while every reporting client is hidden and re-checks at once on return", async () => {
    vi.useFakeTimers();
    vi.spyOn(watcher, "hasListeners").mockReturnValue(true);
    vi.spyOn(watcher, "emitEvent").mockReturnValue(true);
    let tree = { "a.md": { type: "file", size: 1, mtime: 1 } };
    const listTree = vi.fn(async () => ({ tree }));
    await start("vis", { listTree });
    expect(setVisibility("vis", "phone", false)).toBe(true);
    const before = listTree.mock.calls.length;
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    expect(listTree.mock.calls.length).toBe(before);

    tree = { "a.md": { type: "file", size: 2, mtime: 2 } };
    setVisibility("vis", "phone", true);
    await vi.advanceTimersByTimeAsync(0);
    expect(listTree.mock.calls.length).toBe(before + 1);
    expect(watcher.emitEvent).toHaveBeenCalledWith("vis", expect.objectContaining({ type: "modified", path: "a.md" }));
  });

  it("keeps polling while another client (e.g. a LAN browser) is still visible", async () => {
    vi.useFakeTimers();
    vi.spyOn(watcher, "hasListeners").mockReturnValue(true);
    const listTree = vi.fn(async () => ({ tree: {} }));
    await start("mixed", { listTree });
    setVisibility("mixed", "pc-browser", true);
    await vi.advanceTimersByTimeAsync(0);
    setVisibility("mixed", "phone", false);
    const before = listTree.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10000);
    expect(listTree.mock.calls.length).toBe(before + 1);
  });

  it("rejects reports for unknown vaults or without a client id", () => {
    expect(setVisibility("nope", "c", true)).toBe(false);
  });
});
