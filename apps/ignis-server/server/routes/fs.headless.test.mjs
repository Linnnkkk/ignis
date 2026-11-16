import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createRequire } from "module";
import path from "path";
import fs from "fs";
import os from "os";

const require = createRequire(import.meta.url);
const VAULT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "fs-headless-test-"));
process.env.VAULT_ROOT = VAULT_ROOT;
const vaultDir = path.join(VAULT_ROOT, "v");
fs.mkdirSync(path.join(vaultDir, ".obsidian"), { recursive: true });
fs.writeFileSync(path.join(vaultDir, ".obsidian", "workspace.json"), "ORIGINAL");

const config = require("../config");
config.refreshVaults();
const fsRouter = require("./fs");
const { writeCoalescer } = require("@ignis/server-core");
const express = require("express");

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

const post = (route, body, headless) => fetch(base + "/api/fs" + route, {
  method: "POST",
  headers: { "Content-Type": "application/json", ...(headless ? { "X-Vitreus-Headless": "1" } : {}) },
  body: JSON.stringify({ vault: "v", ...body }),
});

describe("headless instance writes", () => {
  it("acknowledges but discards config writes", async () => {
    const res = await post("/writeFile", { path: ".obsidian/workspace.json", content: "HEADLESS" }, true);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, size: 8 });
    await new Promise((r) => setTimeout(r, 50));
    expect(fs.readFileSync(path.join(vaultDir, ".obsidian", "workspace.json"), "utf8")).toBe("ORIGINAL");
  });

  it("discards renames and deletes that touch config", async () => {
    expect((await post("/rename", { oldPath: ".obsidian/workspace.json", newPath: "x.json" }, true)).status).toBe(200);
    const del = await fetch(base + "/api/fs/unlink?vault=v&path=.obsidian%2Fworkspace.json", {
      method: "DELETE", headers: { "X-Vitreus-Headless": "1" },
    });
    expect(del.status).toBe(200);
    expect(fs.existsSync(path.join(vaultDir, ".obsidian", "workspace.json"))).toBe(true);
    expect(fs.existsSync(path.join(vaultDir, "x.json"))).toBe(false);
  });

  it("still writes notes", async () => {
    expect((await post("/writeFile", { path: "日记/速记.md", content: "hi" }, true)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 50));
    expect(fs.readFileSync(path.join(vaultDir, "日记", "速记.md"), "utf8")).toBe("hi");
  });

  it("leaves normal instances untouched", async () => {
    expect((await post("/writeFile", { path: ".obsidian/workspace.json", content: "MAIN" }, false)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 50));
    expect(fs.readFileSync(path.join(vaultDir, ".obsidian", "workspace.json"), "utf8")).toBe("MAIN");
  });
});
