import { afterEach, describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const require = createRequire(import.meta.url);
const { createTrashAdmin, isNativeRequest } = require("./trash-admin");

const BIN = "Vitreus 回收站";
const roots = [];
afterEach(() => roots.splice(0).forEach((root) => fs.rmSync(root, { recursive: true, force: true })));

function setup() {
  const vaultRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ignis-trash-"));
  roots.push(vaultRoot);
  const put = (rel, text = "x") => {
    const file = path.join(vaultRoot, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  fs.mkdirSync(path.join(vaultRoot, "T"));
  const admin = createTrashAdmin({ vaultRoot, TRASH_BIN_NAME: BIN }, () => new Date(2026, 11, 6));
  return { vaultRoot, put, admin, bin: path.join(vaultRoot, BIN) };
}

describe("Vitreus bin admin", () => {
  it("lists deleted items newest day first with days left", async () => {
    const { put, admin } = setup();
    put(`${BIN}/T/2026-11-10/old.md`);
    put(`${BIN}/T/2026-12-06/笔记/新 笔记.md`, "hello");
    fs.mkdirSync(path.join(roots[0], BIN, "T/2026-12-06/空文件夹"), { recursive: true });
    put(`${BIN}/T/not-a-day/x.md`);
    const { items, keepDays } = await admin.list();
    expect(keepDays).toBe(30);
    expect(items.map((i) => [i.day, i.path, i.dir, i.expiresInDays])).toEqual([
      ["2026-12-06", "空文件夹", true, 30],
      ["2026-12-06", "笔记/新 笔记.md", false, 30],
      ["2026-11-10", "old.md", false, 4],
    ]);
    expect(items[1]).toMatchObject({ vault: "T", name: "新 笔记.md", size: 5 });
  });

  it("returns an empty list when there is no bin", async () => {
    const { admin } = setup();
    expect(await admin.list()).toEqual({ keepDays: 30, items: [], truncated: false });
  });

  it("restores into the original folder and prunes empty bin folders", async () => {
    const { vaultRoot, put, admin, bin } = setup();
    put(`${BIN}/T/2026-12-06/a/b/c.md`, "body");
    const result = await admin.restore({ vault: "T", day: "2026-12-06", path: "a/b/c.md" });
    expect(result).toEqual({ ok: true, vault: "T", path: "a/b/c.md" });
    expect(fs.readFileSync(path.join(vaultRoot, "T/a/b/c.md"), "utf8")).toBe("body");
    expect(fs.existsSync(bin) && fs.readdirSync(bin).length).toBe(0);
  });

  it("never overwrites an existing note on restore", async () => {
    const { vaultRoot, put, admin } = setup();
    put("T/c.md", "current");
    put(`${BIN}/T/2026-12-06/c.md`, "deleted");
    put(`${BIN}/T/2026-12-05/c.md`, "older");
    expect((await admin.restore({ vault: "T", day: "2026-12-06", path: "c.md" })).path).toBe("c (恢复).md");
    expect((await admin.restore({ vault: "T", day: "2026-12-05", path: "c.md" })).path).toBe("c (恢复 2).md");
    expect(fs.readFileSync(path.join(vaultRoot, "T/c.md"), "utf8")).toBe("current");
  });

  it("refuses to restore when the vault is gone", async () => {
    const { put, admin } = setup();
    put(`${BIN}/Gone/2026-12-06/c.md`);
    await expect(admin.restore({ vault: "Gone", day: "2026-12-06", path: "c.md" })).rejects.toMatchObject({ code: "VAULT_GONE" });
  });

  it("deletes one item forever and empties the whole bin", async () => {
    const { put, admin, bin } = setup();
    put(`${BIN}/T/2026-12-06/a.md`);
    put(`${BIN}/T/2026-12-06/b.md`);
    put(`${BIN}/U/2026-12-01/c.md`);
    await admin.remove({ vault: "T", day: "2026-12-06", path: "a.md" });
    expect((await admin.list()).items.map((i) => i.path)).toEqual(["b.md", "c.md"]);
    await admin.empty();
    expect(fs.existsSync(bin)).toBe(true);
    expect(fs.readdirSync(bin)).toEqual([]);
  });

  it.each([
    ["traversal", { vault: "T", day: "2026-12-06", path: "../../T/keep.md" }],
    ["absolute", { vault: "T", day: "2026-12-06", path: "/etc/passwd" }],
    ["dot vault", { vault: "..", day: "2026-12-06", path: "keep.md" }],
    ["slash vault", { vault: "T/../..", day: "2026-12-06", path: "keep.md" }],
    ["bad day", { vault: "T", day: "../T", path: "keep.md" }],
    ["backslash", { vault: "T", day: "2026-12-06", path: "..\\keep.md" }],
    ["empty", { vault: "T", day: "2026-12-06", path: "" }],
  ])("rejects %s paths and leaves notes alone", async (_name, body) => {
    const { vaultRoot, put, admin } = setup();
    put("T/keep.md", "safe");
    put(`${BIN}/T/2026-12-06/x.md`);
    await expect(admin.remove(body)).rejects.toMatchObject({ code: expect.stringMatching(/BAD_REQUEST|NOT_FOUND/) });
    await expect(admin.restore(body)).rejects.toBeTruthy();
    expect(fs.readFileSync(path.join(vaultRoot, "T/keep.md"), "utf8")).toBe("safe");
  });

  it("does not follow a symlink out of the bin", async () => {
    const { vaultRoot, put, admin } = setup();
    put("T/secret/keep.md", "safe");
    fs.mkdirSync(path.join(vaultRoot, BIN, "T", "2026-12-06"), { recursive: true });
    fs.symlinkSync(path.join(vaultRoot, "T/secret"), path.join(vaultRoot, BIN, "T/2026-12-06/link"));
    await expect(admin.remove({ vault: "T", day: "2026-12-06", path: "link/keep.md" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(fs.readFileSync(path.join(vaultRoot, "T/secret/keep.md"), "utf8")).toBe("safe");
    await admin.empty();
    expect(fs.readFileSync(path.join(vaultRoot, "T/secret/keep.md"), "utf8")).toBe("safe");
  });
});

describe("native-only guard", () => {
  const req = (ip, headers = {}) => ({ socket: { remoteAddress: ip }, headers });
  it("accepts the native client on loopback only", () => {
    expect(isNativeRequest(req("127.0.0.1", { "content-type": "application/json" }))).toBe(true);
    expect(isNativeRequest(req("::ffff:127.0.0.1"))).toBe(true);
  });
  it("refuses LAN, browser and WebView callers", () => {
    expect(isNativeRequest(req("192.168.0.5"))).toBe(false);
    expect(isNativeRequest(req("127.0.0.1", { origin: "http://127.0.0.1:6791" }))).toBe(false);
    expect(isNativeRequest(req("127.0.0.1", { "sec-fetch-site": "same-origin" }))).toBe(false);
    expect(isNativeRequest(req("127.0.0.1", { "sec-fetch-mode": "no-cors" }))).toBe(false);
  });
});
