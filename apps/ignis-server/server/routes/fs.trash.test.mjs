import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createRequire } from "module";
import path from "path";
import fs from "fs";
import os from "os";

const require = createRequire(import.meta.url);
const VAULT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "fs-trash-test-"));
process.env.VAULT_ROOT = VAULT_ROOT;
const vaultDir = path.join(VAULT_ROOT, "v");
fs.mkdirSync(path.join(vaultDir, "sub"), { recursive: true });

const config = require("../config");
config.refreshVaults();
const fsRouter = require("./fs");
const { writeCoalescer } = require("@ignis/server-core");
const express = require("express");
const bin = path.join(VAULT_ROOT, config.TRASH_BIN_NAME, "v");
const pad = (n) => String(n).padStart(2, "0");
const today = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

let server;
let base;
beforeAll(async () => {
  writeCoalescer.configure({ writeCoalesceMs: 0 });
  const app = express();
  app.use(express.json());
  app.use("/api/fs", fsRouter);
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => {
  server?.close();
  writeCoalescer._reset();
  fs.rmSync(VAULT_ROOT, { recursive: true, force: true });
});

const trash = (p, headers = {}) => fetch(base + "/api/fs/trash", {
  method: "POST",
  headers: { "Content-Type": "application/json", ...headers },
  body: JSON.stringify({ vault: "v", path: p }),
});

describe("trash to the visible bin", () => {
  it("moves a note under the bin by vault and day, keeping its path", async () => {
    fs.writeFileSync(path.join(vaultDir, "sub", "日记.md"), "one");
    const res = await trash("sub/日记.md");
    expect(res.status).toBe(200);
    expect(fs.existsSync(path.join(vaultDir, "sub", "日记.md"))).toBe(false);
    expect(fs.readFileSync(path.join(bin, today(), "sub", "日记.md"), "utf8")).toBe("one");
  });

  it("keeps an earlier deletion of the same name", async () => {
    fs.writeFileSync(path.join(vaultDir, "sub", "日记.md"), "two");
    expect((await trash("sub/日记.md")).status).toBe(200);
    expect(fs.readFileSync(path.join(bin, today(), "sub", "日记.md"), "utf8")).toBe("one");
    expect(fs.readFileSync(path.join(bin, today(), "sub", "日记 2.md"), "utf8")).toBe("two");
  });

  it("moves whole folders and lands a write that was still buffered", async () => {
    fs.mkdirSync(path.join(vaultDir, "proj"));
    await fetch(base + "/api/fs/writeFile", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ vault: "v", path: "proj/a.md", content: "buffered" }),
    });
    expect((await trash("proj")).status).toBe(200);
    expect(fs.existsSync(path.join(vaultDir, "proj"))).toBe(false);
    expect(fs.readFileSync(path.join(bin, today(), "proj", "a.md"), "utf8")).toBe("buffered");
  });

  it("is never listed as a vault", () => {
    config.refreshVaults();
    expect(Object.keys(config.vaults)).toEqual(["v"]);
  });

  it("refuses the vault root, missing files and headless config deletes", async () => {
    expect((await trash("")).status).toBeGreaterThanOrEqual(400);
    expect((await trash("nope.md")).status).toBe(404);
    fs.mkdirSync(path.join(vaultDir, ".obsidian"), { recursive: true });
    fs.writeFileSync(path.join(vaultDir, ".obsidian", "app.json"), "{}");
    expect((await trash(".obsidian/app.json", { "X-Vitreus-Headless": "1" })).status).toBe(200);
    expect(fs.existsSync(path.join(vaultDir, ".obsidian", "app.json"))).toBe(true);
  });

  it("empties days older than thirty days and then the vault folder", async () => {
    const old = new Date(); old.setDate(old.getDate() - 31);
    const recent = new Date(); recent.setDate(recent.getDate() - 29);
    fs.mkdirSync(path.join(bin, today(old)), { recursive: true });
    fs.writeFileSync(path.join(bin, today(old), "x.md"), "old");
    fs.mkdirSync(path.join(bin, today(recent)), { recursive: true });
    await fsRouter.purgeTrashBin();
    expect(fs.existsSync(path.join(bin, today(old)))).toBe(false);
    expect(fs.existsSync(path.join(bin, today(recent)))).toBe(true);
    fs.rmSync(bin, { recursive: true }); fs.mkdirSync(path.join(bin, today(old)), { recursive: true });
    await fsRouter.purgeTrashBin();
    expect(fs.existsSync(bin)).toBe(false);
  });
});
