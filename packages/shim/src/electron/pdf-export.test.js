import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// No browser DOM dependency is installed. Model only the print-document DOM
// operations used by the serializer; assertions inspect the resulting markup.
function printDocument({ adopted = false, blob = false, ready = true } = {}) {
  const node = (tag, attrs = {}, text = "") => ({
    tag, attrs: { ...attrs }, textContent: text, style: { cssText: "" },
    get attributes() { return Object.keys(this.attrs).map(name => ({ name })); },
    set src(value) { this.attrs.src = value; },
    get src() { return this.attrs.src || ""; },
    removeAttribute(name) { delete this.attrs[name]; },
    remove() { this.removed = true; },
    replaceWith(replacement) { this.replacement = replacement; },
    get outerHTML() {
      if (this.removed) return "";
      if (this.replacement) return this.replacement.outerHTML;
      return `<${tag}${Object.entries(this.attrs).map(([k, v]) => ` ${k}="${v}"`).join("")}>${this.textContent}</${tag}>`;
    },
  });
  const sourceStyle = node("style");
  sourceStyle.sheet = { cssRules: [{ cssText: ".print { color: navy; }" }] };
  const sourceImage = node("img", { src: blob ? "blob:private-image" : "https://example.test/image.png", srcset: "blob:private-image 2x" });
  Object.assign(sourceImage, { complete: ready, naturalWidth: ready ? 42 : 0, naturalHeight: 24 });
  const sourceCanvas = node("canvas");
  Object.assign(sourceCanvas, { width: 80, height: 40, toDataURL: () => "data:image/png;base64,CANVAS" });
  sourceCanvas.style.cssText = "width: 80px";
  const style = node("style");
  const image = node("img", sourceImage.attrs);
  const canvas = node("canvas");
  const unsafe = [node("script", {}, "secret()"), node("iframe"), node("object"), node("embed")];
  const content = node("div", { class: "print", onclick: "secret()", onload: "secret()" }, "Printed note");
  const styles = [style];
  const all = () => [...styles, image, canvas, content, ...unsafe];
  const clone = {
    querySelector: selector => selector === "head" ? { appendChild: child => styles.push(child) } : null,
    querySelectorAll: selector => ({ style: styles, img: [image], canvas: [canvas], "script, iframe, object, embed": unsafe, "*": all() })[selector] || [],
    get outerHTML() { return `<html><head>${styles.map(n => n.outerHTML).join("")}</head><body>${all().slice(styles.length).map(n => n.outerHTML).join("")}</body></html>`; },
  };
  const drawImage = vi.fn();
  const doc = {
    title: "Note title", baseURI: "https://example.test/vault/",
    adoptedStyleSheets: adopted ? [{ cssRules: [{ cssText: "@page { margin: 12mm; }" }] }] : [],
    documentElement: { cloneNode: vi.fn(() => clone) },
    querySelector: selector => selector === ".print" ? content : null,
    querySelectorAll: selector => ({ style: [sourceStyle], img: [sourceImage], canvas: [sourceCanvas] })[selector] || [],
    createElement: tag => tag === "canvas" ? { getContext: () => ({ drawImage }), toDataURL: () => "data:image/png;base64,BLOB" } : node(tag),
  };
  return { doc, sourceImage, content, sourceStyle, image, canvas, drawImage };
}

let exportPdf;
let serializePrintDocument;
let host;
beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  host = vi.fn();
  vi.stubGlobal("window", { vtPdf: { export: host }, __popupIframe: { contentDocument: printDocument().doc } });
  ({ exportPdf, serializePrintDocument } = await import("./pdf-export.js"));
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function receipt(result, call = 0) {
  window.__vitreusPdfResult(host.mock.calls[call][0], result);
}

describe("serializePrintDocument", () => {
  it("serializes CSSOM and adopted styles, materializes images/canvases, and strips executable markup without changing the source", () => {
    const fixture = printDocument({ adopted: true, blob: true });
    const html = serializePrintDocument(fixture.doc);
    expect(html).toContain("<!doctype html>");
    expect(html).toContain("Printed note");
    expect(html).toContain(".print { color: navy; }");
    expect(html).toContain("@page { margin: 12mm; }");
    expect(html).toContain("data:image/png;base64,BLOB");
    expect(html).toContain("data:image/png;base64,CANVAS");
    expect(html).not.toMatch(/blob:|srcset=|<canvas|<script|<iframe|<object|<embed|onclick=|onload=/);
    expect(fixture.drawImage).toHaveBeenCalledWith(fixture.sourceImage, 0, 0);
    expect(fixture.canvas.replacement).toMatchObject({ width: 80, height: 40, style: { cssText: "width: 80px" } });
    expect(fixture.sourceImage.src).toBe("blob:private-image");
    expect(fixture.sourceStyle.textContent).toBe("");
  });

  it("rejects missing print content and blob images that are not ready", () => {
    expect(() => serializePrintDocument(undefined)).toThrow("PDF print document is unavailable");
    expect(() => serializePrintDocument({ querySelector: () => null })).toThrow("PDF print document is unavailable");
    expect(() => serializePrintDocument(printDocument({ blob: true, ready: false }).doc)).toThrow("PDF image is not ready");
  });
});

describe("exportPdf native receipt", () => {
  it("sends the print document and safe filename, waits for the matching receipt, then updates the original options filepath", async () => {
    const options = { filepath: "C:\\Vault\\Original.pdf", landscape: true };
    const completed = vi.fn();
    const promise = exportPdf(options).then(completed);
    expect(host).toHaveBeenCalledTimes(1);
    const [id, json] = host.mock.calls[0];
    const payload = JSON.parse(json);
    expect(payload).toMatchObject({ filename: "Original.pdf", baseUrl: "https://example.test/vault/", options: { filepath: "C:\\Vault\\Original.pdf", landscape: true } });
    expect(payload.html).toContain("Printed note");
    await Promise.resolve();
    expect(completed).not.toHaveBeenCalled();
    expect(options.filepath).toBe("C:\\Vault\\Original.pdf");
    window.__vitreusPdfResult(id + 100, { ok: true, path: "/wrong.pdf" });
    await Promise.resolve();
    expect(completed).not.toHaveBeenCalled();
    receipt({ ok: true, path: "file://actual/documents/Original.pdf" });
    await promise;
    expect(completed).toHaveBeenCalledWith("file://actual/documents/Original.pdf");
    expect(options.filepath).toBe("file://actual/documents/Original.pdf");
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    [{ ok: false, error: "disk full" }, "disk full"],
    [{ ok: false, canceled: true }, "PDF export canceled"],
    [{ ok: true, path: "" }, "PDF export failed"],
  ])("rejects unsuccessful native receipt %j without changing the advertised path, then permits retry", async (result, message) => {
    const options = { filepath: "/requested.pdf" };
    const promise = exportPdf(options);
    const rejected = expect(promise).rejects.toThrow(message);
    receipt(result);
    await rejected;
    expect(options.filepath).toBe("/requested.pdf");
    expect(vi.getTimerCount()).toBe(0);
    const retry = exportPdf(options);
    receipt({ ok: true, path: "/actual.pdf" }, 1);
    await expect(retry).resolves.toBe("/actual.pdf");
  });

  it("times out, ignores a late receipt, and lets a fresh job complete independently", async () => {
    const options = { filepath: "/requested.pdf" };
    const first = exportPdf(options);
    const rejected = expect(first).rejects.toThrow("PDF export timed out");
    await vi.advanceTimersByTimeAsync(180000);
    await rejected;
    expect(options.filepath).toBe("/requested.pdf");
    const nextOptions = { filepath: "/next.pdf" };
    const next = exportPdf(nextOptions);
    receipt({ ok: true, path: "/late.pdf" });
    expect(nextOptions.filepath).toBe("/next.pdf");
    receipt({ ok: true, path: "/next-actual.pdf" }, 1);
    await expect(next).resolves.toBe("/next-actual.pdf");
    expect(options.filepath).toBe("/requested.pdf");
  });

  it("rejects a concurrent export without submitting it or disturbing the active job", async () => {
    const first = exportPdf({ filepath: "/first.pdf" });
    await expect(exportPdf({ filepath: "/second.pdf" })).rejects.toThrow("already running");
    expect(host).toHaveBeenCalledTimes(1);
    receipt({ ok: true, path: "/first-actual.pdf" });
    await expect(first).resolves.toBe("/first-actual.pdf");
  });

  it("cleans up synchronous bridge exceptions so retry is possible", async () => {
    host.mockImplementationOnce(() => { throw new Error("bridge disconnected"); });
    await expect(exportPdf({ filepath: "/requested.pdf" })).rejects.toThrow("bridge disconnected");
    expect(vi.getTimerCount()).toBe(0);
    const retry = exportPdf({ filepath: "/requested.pdf" });
    receipt({ ok: true, path: "/actual.pdf" }, 1);
    await expect(retry).resolves.toBe("/actual.pdf");
  });

  it("does not submit or claim success without a native host or a print document", async () => {
    delete window.vtPdf;
    await expect(exportPdf({ filepath: "/requested.pdf" })).rejects.toThrow("supported native host");
    window.vtPdf = { export: host };
    delete window.__popupIframe;
    await expect(exportPdf({ filepath: "/requested.pdf" })).rejects.toThrow("print document is unavailable");
    expect(host).not.toHaveBeenCalled();
  });
});
