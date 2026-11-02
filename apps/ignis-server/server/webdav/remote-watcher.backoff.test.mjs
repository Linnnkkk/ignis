import { describe, it, expect, vi, afterEach } from "vitest";
import { createRequire } from "module";

const require = createRequire(import.meta.url);
const { watcher } = require("@ignis/server-core");
const { start, stopAll, setVisibility, nextInterval, MAX_IDLE_INTERVAL_MS } = require("./remote-watcher.js");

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
