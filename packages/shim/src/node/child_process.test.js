import { describe, it, expect, vi, beforeEach } from "vitest";

const Notice = vi.fn();
vi.stubGlobal("window", { __ignis: { obsidian: { Notice } } });
const cp = await import("./child_process.js");

describe("child_process without programs", () => {
  beforeEach(() => Notice.mockClear());

  it("reads the program out of a quoted command line", () => {
    expect(cp.programName('"/usr/local/bin/pandoc" "a b.md" -o x.docx')).toBe("pandoc");
    expect(cp.programName("C:\\Tools\\pandoc.exe --version")).toBe("pandoc");
    expect(cp.programName("git status")).toBe("git");
  });

  it("exec reports ENOENT through the callback instead of throwing", async () => {
    const result = await new Promise((resolve) => cp.exec("git --version", {}, (err, out, errOut) => resolve({ err, out, errOut })));
    expect(result.err.code).toBe("ENOENT");
    expect(result.err.message).toContain("git");
    expect(result.out).toBe("");
  });

  it("spawn returns a child that emits error then close", async () => {
    const child = cp.spawn("pandoc", ["-v"]);
    const events = [];
    child.on("error", (e) => events.push(["error", e.code]));
    await new Promise((resolve) => child.on("close", (code) => { events.push(["close", code]); resolve(); }));
    expect(events).toEqual([["error", "ENOENT"], ["close", -2]]);
    child.stdout.setEncoding("utf8");
    child.stdin.end();
  });

  it("sync variants follow Node: execSync throws, spawnSync returns the error", () => {
    expect(() => cp.execSync("pandoc --version")).toThrow(/Pandoc/);
    expect(cp.spawnSync("pandoc", ["--version"]).error.code).toBe("ENOENT");
  });

  it("tells the user once about Pandoc and stays quiet for other programs", async () => {
    const fresh = await import("./child_process.js?again");
    fresh.execFile("pandoc", ["in.md"], () => {});
    fresh.spawn("/opt/pandoc", []);
    fresh.exec("git status", () => {});
    expect(Notice).toHaveBeenCalledTimes(1);
    expect(Notice.mock.calls[0][0]).toContain("导出为 PDF");
  });
});
