// Obsidian renders a separate print document. Export that document, never the UI.
let nextId = 0;
const pending = new Map();

export function installPdfResult() {
  if (window.__vitreusPdfResult) return;
  window.__vitreusPdfPickerOpened = (id) => {
    const job = pending.get(id);
    if (!job) return false;
    clearTimeout(job.timer);
    return true;
  };
  window.__vitreusPdfResult = (id, result) => {
    const job = pending.get(id);
    if (!job) return;
    pending.delete(id);
    clearTimeout(job.timer);
    if (result?.ok && typeof result.path === "string" && result.path) {
      job.resolve(result.path);
    } else {
      job.reject(new Error(result?.canceled ? "PDF export canceled" : result?.error || "PDF export failed"));
    }
  };
}

export function serializePrintDocument(doc) {
  if (!doc?.querySelector(".print")) throw new Error("PDF print document is unavailable");
  const clone = doc.documentElement.cloneNode(true);
  // Adopted stylesheets have no DOM nodes. Include them as well as normal styles.
  for (const sheet of doc.adoptedStyleSheets || []) {
    const style = doc.createElement("style");
    style.textContent = Array.from(sheet.cssRules, rule => rule.cssText).join("\n");
    clone.querySelector("head").appendChild(style);
  }
  // Blob URLs belong to the original WebView and cannot be loaded by the export view.
  const sourceImages = Array.from(doc.querySelectorAll("img"));
  const images = Array.from(clone.querySelectorAll("img"));
  sourceImages.forEach((image, index) => {
    if (!(image.currentSrc || image.src).startsWith("blob:")) return;
    if (!image.complete || !image.naturalWidth) throw new Error("PDF image is not ready");
    const canvas = doc.createElement("canvas");
    canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
    canvas.getContext("2d").drawImage(image, 0, 0);
    images[index].src = canvas.toDataURL("image/png");
    images[index].removeAttribute("srcset");
  });
  const canvases = Array.from(clone.querySelectorAll("canvas"));
  Array.from(doc.querySelectorAll("canvas")).forEach((canvas, index) => {
    const image = doc.createElement("img");
    image.src = canvas.toDataURL("image/png");
    image.style.cssText = canvas.style.cssText;
    image.width = canvas.width; image.height = canvas.height;
    canvases[index].replaceWith(image);
  });
  // Obsidian can populate <style> via CSSOM; outerHTML omits inserted rules.
  const sourceStyles = Array.from(doc.querySelectorAll("style"));
  const clonedStyles = Array.from(clone.querySelectorAll("style"));
  sourceStyles.forEach((source, index) => {
    const style = clonedStyles[index];
    const sheet = source.sheet;
    if (sheet) style.textContent = Array.from(sheet.cssRules, rule => rule.cssText).join("\n");
  });
  clone.querySelectorAll("script, iframe, object, embed").forEach(node => node.remove());
  clone.querySelectorAll("*").forEach(node => {
    for (const attribute of Array.from(node.attributes)) {
      if (/^on/i.test(attribute.name)) node.removeAttribute(attribute.name);
    }
  });
  return "<!doctype html>" + clone.outerHTML;
}

export async function exportPdf(options) {
  if (!window.vtPdf || typeof window.vtPdf.export !== "function") {
    throw new Error("PDF export requires a supported native host");
  }
  if (pending.size) throw new Error("A PDF export is already running");
  const doc = window.__popupIframe?.contentDocument;
  const html = serializePrintDocument(doc);
  const filename = String(options?.filepath || doc.title || "note.pdf").split(/[/\\]/).pop();
  installPdfResult();
  const id = ++nextId;
  const path = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error("PDF export timed out"));
    }, 180000);
    pending.set(id, { resolve, reject, timer });
    try {
      window.vtPdf.export(id, JSON.stringify({ html, baseUrl: doc.baseURI, filename, options }));
    } catch (error) {
      pending.delete(id); clearTimeout(timer); reject(error);
    }
  });
  // The original options object is also used by Obsidian's success notice.
  options.filepath = path;
  return path;
}
