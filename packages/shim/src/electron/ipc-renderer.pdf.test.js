import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../ui-registry.js", () => ({ showVaultManager: vi.fn() }));
vi.mock("@ignis/services", () => ({ vaultService: {} }));
vi.mock("../util/send-request.js", () => ({ sendRequest: vi.fn() }));
vi.mock("./pdf-export.js", () => ({ exportPdf: vi.fn() }));

import { exportPdf } from "./pdf-export.js";
import { ipcRenderer } from "./ipc-renderer.js";

// This is the actual Obsidian gf calling convention: resolve is registered
// directly, so Electron's first event argument is assimilated by the Promise.
function gf(options) {
  return new Promise(resolve => {
    ipcRenderer.once("print-to-pdf", resolve);
    ipcRenderer.send("print-to-pdf", options);
  });
}

beforeEach(() => {
  vi.stubGlobal("window", {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  exportPdf.mockReset();
  ipcRenderer.removeAllListeners();
});
afterEach(() => {
  ipcRenderer.removeAllListeners();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("print-to-pdf IPC and Obsidian gf", () => {
  it("keeps gf pending until export succeeds and exposes the updated filepath before success continuation", async () => {
    const options = { filepath: "/requested.pdf" };
    let complete;
    exportPdf.mockImplementation(actualOptions => new Promise(resolve => {
      complete = () => {
        actualOptions.filepath = "file://documents/actual.pdf";
        resolve(actualOptions.filepath);
      };
    }));
    const successNotice = vi.fn(() => options.filepath);
    const promise = gf(options).then(successNotice);
    expect(exportPdf).toHaveBeenCalledWith(options);
    await Promise.resolve();
    expect(successNotice).not.toHaveBeenCalled();
    complete();
    await expect(promise).resolves.toBe("file://documents/actual.pdf");
    expect(successNotice).toHaveBeenCalledTimes(1);
  });

  it.each(["disk full", "PDF export canceled", "PDF export timed out", "A PDF export is already running"])("makes gf reject on %s, never enter its success continuation", async message => {
    const options = { filepath: "/requested.pdf" };
    exportPdf.mockRejectedValue(new Error(message));
    const successNotice = vi.fn();
    const promise = gf(options).then(successNotice);
    await expect(promise).rejects.toThrow(message);
    expect(successNotice).not.toHaveBeenCalled();
    expect(options.filepath).toBe("/requested.pdf");
  });

  it("emits an ordinary success event and a path payload to explicit Electron listeners", async () => {
    exportPdf.mockResolvedValue("/actual.pdf");
    const response = new Promise(resolve => {
      ipcRenderer.once("print-to-pdf", (event, payload) => resolve({ event, payload }));
    });
    ipcRenderer.send("print-to-pdf", { filepath: "/requested.pdf" });
    const { event, payload } = await response;
    expect(event).toEqual({});
    expect(event.then).toBeUndefined();
    expect(payload).toEqual({ success: true, path: "/actual.pdf" });
  });

  it("emits a lazy rejecting thenable as the failure event and preserves the explicit error payload", async () => {
    exportPdf.mockRejectedValue(new Error("native save failed"));
    const response = new Promise(resolve => {
      ipcRenderer.once("print-to-pdf", (event, payload) => resolve({ event, payload }));
    });
    ipcRenderer.send("print-to-pdf", {});
    const { event, payload } = await response;
    expect(typeof event.then).toBe("function");
    expect(event).not.toBeInstanceOf(Promise);
    expect(payload).toEqual({ success: false, error: "native save failed" });
    await expect(Promise.resolve(event)).rejects.toThrow("native save failed");
  });

  it("a once listener cannot let an old failed job reject the next gf export", async () => {
    exportPdf.mockRejectedValueOnce(new Error("PDF export canceled")).mockResolvedValueOnce("/retry.pdf");
    await expect(gf({ filepath: "/first.pdf" })).rejects.toThrow("PDF export canceled");
    await expect(gf({ filepath: "/retry.pdf" })).resolves.toEqual({});
    expect(exportPdf).toHaveBeenCalledTimes(2);
  });

  it("keeps concurrent gf calls attached to their own export result", async () => {
    const completions = [];
    exportPdf.mockImplementation(() => new Promise((resolve, reject) => {
      completions.push({ resolve, reject });
    }));
    const firstSuccess = vi.fn();
    const secondSuccess = vi.fn();
    const firstFailure = vi.fn();
    const secondFailure = vi.fn();
    const first = gf({ filepath: "/first.pdf" }).then(firstSuccess, firstFailure);
    const second = gf({ filepath: "/second.pdf" }).then(secondSuccess, secondFailure);
    expect(completions).toHaveLength(2);
    completions[1].reject(new Error("second save canceled"));
    // Drain Promise resolution and thenable assimilation, without real sleeps.
    for (let i = 0; i < 8; i++) await Promise.resolve();
    expect(firstSuccess).not.toHaveBeenCalled();
    expect(firstFailure).not.toHaveBeenCalled();
    expect(secondFailure).toHaveBeenCalledWith(expect.objectContaining({ message: "second save canceled" }));
    expect(secondSuccess).not.toHaveBeenCalled();
    completions[0].resolve("/actual-first.pdf");
    for (let i = 0; i < 8; i++) await Promise.resolve();
    expect(firstSuccess).toHaveBeenCalledTimes(1);
    expect(firstFailure).not.toHaveBeenCalled();
    expect(secondFailure).toHaveBeenCalledWith(expect.objectContaining({ message: "second save canceled" }));
    expect(secondSuccess).not.toHaveBeenCalled();
    await Promise.all([first, second]);
  });

  it("_emit failure makes a Promise using once(resolve) reject through thenable assimilation", async () => {
    const success = vi.fn();
    const promise = new Promise(resolve => {
      ipcRenderer.once("print-to-pdf", resolve);
    }).then(success);
    ipcRenderer._emit("print-to-pdf", { success: false, error: "emitted failure" });
    await expect(promise).rejects.toThrow("emitted failure");
    expect(success).not.toHaveBeenCalled();
  });

  it("does not apply PDF failure thenables to unrelated IPC channels", () => {
    const listener = vi.fn();
    ipcRenderer.once("request-id", listener);
    ipcRenderer._emit("request-id", { success: false, error: "request failed" });
    expect(listener).toHaveBeenCalledWith({}, { success: false, error: "request failed" });
  });
});
