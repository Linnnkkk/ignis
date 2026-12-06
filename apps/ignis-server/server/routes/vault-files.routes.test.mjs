import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { Readable } from "stream";
import { createRequire } from "module";
import path from "path";
import fs from "fs";
import os from "os";

const require = createRequire(import.meta.url);

const VAULT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "vault-files-"));
const DATA_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "vault-files-data-"));
const OUTSIDE = fs.mkdtempSync(path.join(os.tmpdir(), "vault-files-outside-"));
process.env.VAULT_ROOT = VAULT_ROOT;
process.env.DATA_ROOT = DATA_ROOT;

const VAULT_ID = "v";
const LINKED_VAULT_ID = "linked";
const SPACED_VAULT_ID = "My Vault";
const VAULT = path.join(VAULT_ROOT, VAULT_ID);
fs.mkdirSync(path.join(VAULT_ROOT, SPACED_VAULT_ID));
fs.writeFileSync(path.join(VAULT_ROOT, SPACED_VAULT_ID, "c.md"), "spaced");
const LINKED_VAULT_TARGET = path.join(OUTSIDE, "vault-elsewhere");
fs.mkdirSync(LINKED_VAULT_TARGET);
fs.writeFileSync(path.join(LINKED_VAULT_TARGET, "b.md"), "elsewhere");
fs.mkdirSync(path.join(VAULT, "notes"), { recursive: true });
fs.writeFileSync(path.join(VAULT, "notes", "a.md"), "inside");
fs.writeFileSync(path.join(OUTSIDE, "secret.txt"), "outside");

// Symlink creation needs privilege or Developer Mode on Windows.
let canSymlink = false;

try {
  fs.symlinkSync(
    path.join(OUTSIDE, "secret.txt"),
    path.join(VAULT, "escape.txt"),
    "file",
  );
  fs.symlinkSync(OUTSIDE, path.join(VAULT, "escapedir"), "dir");
  fs.symlinkSync(
    path.join(OUTSIDE, "secret.txt"),
    path.join(VAULT, "index.html"),
    "file",
  );
  fs.symlinkSync(
    LINKED_VAULT_TARGET,
    path.join(VAULT_ROOT, LINKED_VAULT_ID),
    "dir",
  );
  canSymlink = true;
} catch {
  canSymlink = false;
}

const serveVaultFile = require("./vault-files");
const { writeCoalescer } = require("@ignis/server-core");
const express = require("express");

let server;
let base;

beforeAll(async () => {
  const app = express();
  app.use("/vault-files", serveVaultFile);

  await new Promise((resolve) => {
    server = app.listen(0, resolve);
  });

  base = `http://127.0.0.1:${server.address().port}/vault-files`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));

  for (const dir of [VAULT_ROOT, DATA_ROOT, OUTSIDE]) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("/vault-files", () => {
  it("serves a file inside the vault", async () => {
    const res = await fetch(`${base}/${VAULT_ID}/notes/a.md`);

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("inside");
  });

  // ★ Vitreus：库内 HTML/SVG 当网页打开时关进沙箱，不能以 App 的身份运行脚本
  it("sandboxes every vault file it serves", async () => {
    const res = await fetch(`${base}/${VAULT_ID}/notes/a.md`);

    expect(res.headers.get("content-security-policy")).toBe("sandbox");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("sandboxes an HTML file from the vault", async () => {
    fs.writeFileSync(path.join(VAULT, "page.html"), "<script>parent.app</script>");
    const res = await fetch(`${base}/${VAULT_ID}/page.html`);

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^text\/html/);
    expect(res.headers.get("content-security-policy")).toBe("sandbox");
  });

  it("sandboxes refusals too", async () => {
    const res = await fetch(`${base}/${VAULT_ID}/..%2f..%2fetc%2fpasswd`);

    expect(res.headers.get("content-security-policy")).toBe("sandbox");
  });

  it("serves a file from a vault whose ID is percent-encoded in the URL", async () => {
    const res = await fetch(
      `${base}/${encodeURIComponent(SPACED_VAULT_ID)}/c.md`,
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("spaced");
  });

  it("serves a write that has not reached the disk yet", async () => {
    const file = path.join(VAULT, "notes", "pending.md");
    writeCoalescer.configure({ writeCoalesceMs: 60000 });
    await writeCoalescer.writeCoalesced(file, "on disk", "utf-8");
    await writeCoalescer.writeCoalesced(file, "not on disk yet", "utf-8");

    const res = await fetch(`${base}/${VAULT_ID}/notes/pending.md`);

    expect(await res.text()).toBe("not on disk yet");
    expect(fs.readFileSync(file, "utf-8")).toBe("on disk");

    await writeCoalescer.flushAll();
    writeCoalescer.configure({ writeCoalesceMs: 0 });
  });

  it("refuses a path that leaves the vault", async () => {
    const res = await fetch(`${base}/${VAULT_ID}/..%2F..%2Fsecret.txt`);

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: "Path traversal rejected",
      code: "EACCES",
    });
  });

  it("answers not found for a vault ID with a malformed escape", async () => {
    const res = await fetch(`${base}/%E0%A4%A/notes/a.md`);

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Vault not found" });
  });

  it("refuses a path with a malformed escape", async () => {
    const res = await fetch(`${base}/${VAULT_ID}/%E0%A4%A`);

    expect(res.status).toBe(403);
  });

  it.skipIf(!canSymlink)(
    "refuses a file symlink that points outside the vault",
    async () => {
      const res = await fetch(`${base}/${VAULT_ID}/escape.txt`);

      expect(res.status).toBe(403);
      expect(await res.text()).not.toContain("outside");
    },
  );

  it.skipIf(!canSymlink)(
    "refuses a file under a directory symlink that points outside the vault",
    async () => {
      const res = await fetch(`${base}/${VAULT_ID}/escapedir/secret.txt`);

      expect(res.status).toBe(403);
      expect(await res.text()).not.toContain("outside");
    },
  );

  it.skipIf(!canSymlink)(
    "does not serve the vault root's index.html when it is a symlink out of the vault",
    async () => {
      const res = await fetch(`${base}/${VAULT_ID}/`);

      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain("outside");
    },
  );

  it.skipIf(!canSymlink)(
    "serves a file from a vault whose folder is a symlink",
    async () => {
      const res = await fetch(`${base}/${LINKED_VAULT_ID}/b.md`);

      expect(res.status).toBe(200);
      expect(await res.text()).toBe("elsewhere");
    },
  );
});

// ★ Vitreus：WebDAV 库的文件不在本地，从远端流式读取
describe("/vault-files on a WebDAV vault", () => {
  const registry = require("../webdav/registry");
  let opened;

  function useRemote() {
    opened = [];
    vi.spyOn(registry, "backendForVaultId").mockImplementation((id) => id !== VAULT_ID ? null : {
      openReadStream: async (rel, options) => {
        opened.push({ rel, options });
        return {
          status: options.range ? 206 : 200,
          headers: { "content-length": "5", etag: '"e1"', "set-cookie": "leak=1" },
          stream: Readable.from([Buffer.from("remote")]),
        };
      },
    });
  }

  afterEach(() => vi.restoreAllMocks());

  it("streams the file from the remote with its validators", async () => {
    useRemote();
    const res = await fetch(`${base}/${VAULT_ID}/sub/pic.png`, { headers: { range: "bytes=0-4", "if-none-match": '"e0"' } });

    expect(res.status).toBe(206);
    expect(res.headers.get("etag")).toBe('"e1"');
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(res.headers.get("content-security-policy")).toBe("sandbox");
    expect(opened).toEqual([{ rel: "sub/pic.png", options: { range: "bytes=0-4", ifRange: undefined, ifNoneMatch: '"e0"' } }]);
  });

  it("refuses writes", async () => {
    useRemote();
    const res = await fetch(`${base}/${VAULT_ID}/sub/pic.png`, { method: "PUT", body: "x" });

    expect(res.status).toBe(405);
    expect(opened).toEqual([]);
  });

  it("refuses the vault root", async () => {
    useRemote();
    const res = await fetch(`${base}/${VAULT_ID}/`);

    expect(res.status).toBe(403);
    expect(opened).toEqual([]);
  });

  it("refuses a path that leaves the vault before asking the remote", async () => {
    useRemote();
    const res = await fetch(`${base}/${VAULT_ID}/..%2f..%2fetc%2fpasswd`);

    expect(res.status).toBe(403);
    expect(opened).toEqual([]);
  });
});
