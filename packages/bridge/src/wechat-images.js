import { proxyFetch } from "../../shim/src/util/proxy/proxy.js";
import { arrayBufferToBase64 } from "../../shim/src/util/base64.js";

const MAX_BYTES = 12 * 1024 * 1024;
const IMAGE_TYPES = new Set([
  "image/jpeg", "image/png", "image/gif", "image/webp", "image/avif",
  "image/bmp", "image/x-icon", "image/vnd.microsoft.icon",
]);
const IMAGE_HEADERS = {
  Accept: "image/avif,image/webp,image/png,image/jpeg,image/gif,image/bmp,image/x-icon",
  "User-Agent": "Mozilla/5.0",
};

export function isWechatImageUrl(src) {
  // Check the literal authority too: URL normalizes backslashes and encoded hosts.
  if (!/^https:\/\/(?:mmbiz\.qpic\.cn|mmbiz\.qlogo\.cn)(?::443)?(?:[/?#]|$)/i.test(src)) {
    return false;
  }
  try {
    const url = new URL(src);
    return url.protocol === "https:" && !url.username && !url.password &&
      !url.port && ["mmbiz.qpic.cn", "mmbiz.qlogo.cn"].includes(url.hostname);
  } catch {
    return false;
  }
}

// Optional dependencies let tests exercise the DOM lifecycle without a browser.
export function initWechatImages({
  root = document,
  request = proxyFetch,
  Observer = MutationObserver,
  objectUrls = URL,
  warn = (error) => console.warn("[ignis-bridge] WeChat image failed:", error.message),
} = {}) {
  const states = new Map();
  let queue = [];
  let active = 0;
  let disposed = false;

  const current = (img, state) => !disposed && img.isConnected &&
    states.get(img) === state && img.getAttribute("src") === state.source;

  function release(img, state) {
    states.delete(img);
    if (img.getAttribute("src") === state.blobUrl ||
        (state.dataUrl && img.getAttribute("src") === state.dataUrl)) {
      img.setAttribute("src", state.source);
    }
    if (state.blobUrl) objectUrls.revokeObjectURL(state.blobUrl);
    state.body = null;
    state.dataUrl = null;
  }

  function fail(img, state, error) {
    if (states.get(img) !== state || disposed || !img.isConnected) return;
    if (state.blobUrl) {
      const blobUrl = state.blobUrl;
      state.blobUrl = null;
      if (img.getAttribute("src") === blobUrl) img.setAttribute("src", state.source);
      objectUrls.revokeObjectURL(blobUrl);
    }
    warn(error);
  }

  async function load(img, state) {
    try {
      const response = await request({
        url: state.source, method: "GET", headers: { ...IMAGE_HEADERS },
      });
      if (!current(img, state)) return;
      const headers = Object.fromEntries(Object.entries(response.headers || {})
        .map(([key, value]) => [key.toLowerCase(), value]));
      const type = String(headers["content-type"] || "").split(";")[0].trim().toLowerCase();
      if (response.status !== 200 || !IMAGE_TYPES.has(type)) {
        throw new Error("Unexpected image status or content type");
      }
      const body = response.body;
      if (!(body instanceof ArrayBuffer) || !body.byteLength || body.byteLength > MAX_BYTES ||
          Number(headers["content-length"]) > MAX_BYTES) {
        throw new Error("Image body is empty, invalid, or exceeds 12 MiB");
      }
      state.body = body;
      state.type = type;
      state.blobUrl = objectUrls.createObjectURL(new Blob([body], { type }));
      img.setAttribute("src", state.blobUrl);
    } catch (error) {
      if (current(img, state)) fail(img, state, error);
    }
  }

  function pump() {
    while (!disposed && active < 4 && queue.length) {
      const [img, state] = queue.shift();
      if (!current(img, state)) continue;
      active++;
      load(img, state).finally(() => {
        active--;
        pump();
      });
    }
  }

  function scanImage(img) {
    if (disposed || img.tagName !== "IMG") return;
    const src = img.getAttribute("src");
    const previous = states.get(img);
    if (previous && img.isConnected &&
        (src === previous.source || src === previous.blobUrl ||
          (previous.dataUrl && src === previous.dataUrl))) return;
    if (previous) release(img, previous);
    if (!img.isConnected || !isWechatImageUrl(src)) return;
    const state = { source: src, blobUrl: null };
    states.set(img, state);
    queue.push([img, state]);
  }

  function scan(node) {
    scanImage(node);
    for (const img of node.querySelectorAll?.("img") || []) scanImage(img);
  }

  function onError(event) {
    const img = event.target;
    const state = states.get(img);
    if (state?.blobUrl && img.getAttribute("src") === state.blobUrl && state.body) {
      // Some embedded WebViews reject a blob image despite accepting its bytes.
      // Retry those same bytes once as data; no extra CDN/proxy request is sent.
      const previousUrl = state.blobUrl;
      state.dataUrl = `data:${state.type};base64,${arrayBufferToBase64(state.body)}`;
      state.body = null;
      state.blobUrl = null;
      img.setAttribute("src", state.dataUrl);
      objectUrls.revokeObjectURL(previousUrl);
    } else if (state?.dataUrl && img.getAttribute("src") === state.dataUrl) {
      img.setAttribute("src", state.source);
      state.dataUrl = null;
      fail(img, state, new Error("Proxied image bytes could not be decoded"));
    }
  }

  function onLoad(event) {
    const state = states.get(event.target);
    if (state && event.target.getAttribute("src") === state.blobUrl) state.body = null;
  }

  const observer = new Observer((records) => {
    for (const record of records) {
      if (record.type === "attributes") scanImage(record.target);
      else for (const node of record.addedNodes) scan(node);
    }
    for (const [img, state] of states) {
      if (!img.isConnected) release(img, state);
    }
    // Drop detached/superseded queued nodes so they are not retained by the loader.
    queue = queue.filter(([img, state]) => current(img, state));
    pump();
  });
  observer.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ["src"] });
  root.addEventListener("error", onError, true);
  root.addEventListener("load", onLoad, true);
  scan(root);
  pump();

  return () => {
    disposed = true;
    observer.disconnect();
    root.removeEventListener("error", onError, true);
    root.removeEventListener("load", onLoad, true);
    queue = [];
    for (const [img, state] of states) release(img, state);
  };
}
