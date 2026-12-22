import { afterEach, expect, test } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createLocalTimes } from "./local-times.js";

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const target = 1600000000123;
function fixture(code = "EPERM") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ignis-mtime-"));
  roots.push(root);
  const p = path.join(root, "note.md");
  fs.writeFileSync(p, "abc");
  const io = Object.create(fs.promises);
  io.utimes = async () => { throw Object.assign(new Error(code), { code }); };
  return { root, p, io, times: createLocalTimes(root, io) };
}

test("cold reads preserve requested mtime until a same-size edit", async () => {
  const { root, p, times } = fixture();
  const stat = fs.statSync(p);
  expect(times.visible(p, stat)).toBe(stat.mtimeMs);
  await times.set(p, target, target);
  expect(fs.statSync(p).mtimeMs).toBe(stat.mtimeMs);
  const cold = createLocalTimes(root);
  expect(cold.visible(p, fs.statSync(p))).toBe(target);
  fs.writeFileSync(p, "xyz");
  fs.utimesSync(p, 1700000000, 1700000000);
  const changed = fs.statSync(p);
  expect(cold.visible(p, changed)).toBe(changed.mtimeMs);
  expect(times.visible(p, changed)).toBe(changed.mtimeMs);
});

test("a record survives a reboot that renumbers the shared folder's device", async () => {
  const { root, p, times } = fixture();
  await times.set(p, target, target);
  const stat = fs.statSync(p);
  stat.dev += 4;
  expect(createLocalTimes(root).visible(p, stat)).toBe(target);
  stat.ino += 1;
  expect(createLocalTimes(root).visible(p, stat)).toBe(stat.mtimeMs);
});

test("native success clears an earlier record", async () => {
  const { root, p, times } = fixture();
  await times.set(p, target, target);
  await createLocalTimes(root).set(p, target + 5000, target + 5000);
  expect(fs.readdirSync(path.join(root, "vt-times-v1"))).toEqual([]);
});

test("unrelated failures, directories and non-embedded hosts never fall back", async () => {
  const { root, p, io, times } = fixture();
  await expect(times.set(root, target, target)).rejects.toMatchObject({ code: "EPERM" });
  await expect(createLocalTimes(null, io).set(p, target, target)).rejects.toMatchObject({ code: "EPERM" });
  await expect(fixture("EACCES").times.set(p, target, target)).rejects.toMatchObject({ code: "EACCES" });
  await expect(times.set(p + ".gone", target, target)).rejects.toMatchObject({ code: "ENOENT" });
  expect(fs.existsSync(path.join(root, "vt-times-v1"))).toBe(false);
});

test("ignore corrupt records and reject a concurrent change", async () => {
  const { root, p, io, times } = fixture();
  await times.set(p, target, target);
  const dir = path.join(root, "vt-times-v1");
  fs.writeFileSync(path.join(dir, fs.readdirSync(dir)[0]), "{");
  expect(createLocalTimes(root).visible(p, fs.statSync(p))).toBe(fs.statSync(p).mtimeMs);
  const deny = io.utimes;
  io.utimes = async () => { fs.appendFileSync(p, "!"); return deny(); };
  await expect(times.set(p, target, target)).rejects.toMatchObject({ code: "EPERM" });
});

test("a nested record survives a directory rename, restart and recursive cleanup", async () => {
  const { root, io, times } = fixture();
  const src = path.join(root, "src");
  const dst = path.join(root, "dst");
  fs.mkdirSync(path.join(src, "sub"), { recursive: true });
  const file = path.join(src, "sub", "note.md");
  fs.writeFileSync(file, "abc");
  await times.set(file, target, target);
  await createLocalTimes(root, io).relocate(src, dst, () => io.rename(src, dst));
  const moved = path.join(dst, "sub", "note.md");
  const cold = createLocalTimes(root);
  expect(cold.visible(moved, fs.statSync(moved))).toBe(target);
  await cold.relocate(dst, null, () => io.rm(dst, { recursive: true }));
  expect(fs.readdirSync(path.join(root, "vt-times-v1"))).toEqual([]);
});

test("failed rename retains source and destination records", async () => {
  const { root, p, times } = fixture();
  const dst = path.join(root, "dst");
  fs.writeFileSync(dst, "two");
  await times.set(p, target, target);
  await times.set(dst, target, target + 1);
  await expect(times.relocate(p, dst, async () => { throw Error("busy"); })).rejects.toThrow("busy");
  const cold = createLocalTimes(root);
  expect(cold.visible(p, fs.statSync(p))).toBe(target);
  expect(cold.visible(dst, fs.statSync(dst))).toBe(target + 1);
});

test("an edit during a move invalidates the old time", async () => {
  const { root, p, times } = fixture();
  const dst = path.join(root, "dst");
  await times.set(p, target, target);
  await times.relocate(p, dst, async () => {
    fs.renameSync(p, dst);
    fs.appendFileSync(dst, "changed");
  });
  const after = fs.statSync(dst);
  expect(times.visible(dst, after)).toBe(after.mtimeMs);
});

test("failed persistence rejects utimes but does not undo an already committed move", async () => {
  const { root, io, p, times } = fixture();
  const dst = path.join(root, "dst");
  await times.set(p, target, target);
  io.writeFile = async () => { throw Error("full"); };
  await expect(times.set(p, target, target + 1)).rejects.toThrow("full");
  expect(times.visible(p, fs.statSync(p))).toBe(target);
  await times.relocate(p, dst, () => io.rename(p, dst));
  const after = fs.statSync(dst);
  expect(times.visible(dst, after)).toBe(after.mtimeMs);
  expect(fs.readdirSync(path.join(root, "vt-times-v1"))).toEqual([]);
});

test("bounds parallel moves and keeps valid siblings after a record fails", async () => {
  const { root, io, times } = fixture();
  const from = path.join(root, "folder");
  const to = path.join(root, "moved");
  fs.mkdirSync(from);
  const files = Array.from({ length: 22 }, (_, i) => i + ".md");
  for (const [i, name] of files.entries()) {
    const p = path.join(from, name);
    fs.writeFileSync(p, "note");
    await times.set(p, target, target + i);
  }

  let active = 0;
  let peak = 0;
  let moves = 0;
  io.rename = async (a, b) => {
    active++;
    peak = Math.max(active, peak);
    try {
      await new Promise((resolve) => setTimeout(resolve, 2));
      if (++moves === 3) throw Error("record locked");
      return await fs.promises.rename(a, b);
    } finally {
      active--;
    }
  };
  await times.relocate(from, to, () => fs.promises.rename(from, to));
  expect(active).toBe(0);
  expect(peak).toBeLessThanOrEqual(8);
  expect(moves).toBe(files.length);
  const cold = createLocalTimes(root);
  let fallback = 0;
  for (const [i, name] of files.entries()) {
    const p = path.join(to, name);
    const stat = fs.statSync(p);
    const time = cold.visible(p, stat);
    if (time === stat.mtimeMs) fallback++;
    else expect(time).toBe(target + i);
    expect(times.visible(p, stat)).toBe(time);
    expect(fs.readFileSync(p, "utf8")).toBe("note");
  }
  expect(fallback).toBe(1);
});

test("moving an unchanged child reuses its record without writing a new one", async () => {
  const { root, p, io, times } = fixture();
  const from = path.join(root, "old");
  const to = path.join(root, "new");
  fs.mkdirSync(from);
  const child = path.join(from, "file.md");
  fs.renameSync(p, child);
  const original = fs.lstatSync(child);
  await times.set(child, target, target);
  const dest = path.join(to, "file.md");
  // Model a filesystem that leaves child timestamps intact on parent moves.
  io.lstat = async (file) => file === dest ? original : fs.promises.lstat(file);
  io.writeFile = async () => { throw Error("unexpected rewrite"); };
  await times.relocate(from, to, () => fs.promises.rename(from, to));
  expect(createLocalTimes(root).visible(dest, original)).toBe(target);
  expect(times.visible(child, original)).toBe(original.mtimeMs);
  expect(fs.readdirSync(path.join(root, "vt-times-v1"))).toHaveLength(1);
});
