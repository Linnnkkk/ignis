import { isSameOrigin, isDirectFetchHost } from "../util/url.js";
import { openProxyStream } from "../util/proxy/proxy.js";
import { desktopHeaders } from "../util/desktop-identity.js";
import { hasHeader } from "../util/headers.js";

const NULL_BODY_STATUSES = new Set([204, 205, 304]);

function redactUrl(url) {
  try {
    const parsed = new URL(url);

    return parsed.origin + parsed.pathname;
  } catch {
    return url.split(/[?#]/)[0];
  }
}

function isTextBody(body) {
  return typeof body === "string" || body instanceof URLSearchParams;
}

async function readRequestBody(request, initBody) {
  if (isTextBody(initBody)) {
    return request.text();
  }

  if (request.method === "GET" || request.method === "HEAD") {
    return null;
  }

  const bytes = await request.arrayBuffer();

  return bytes.byteLength === 0 && initBody == null ? null : bytes;
}

function toResponse({ status, headers, body }, method) {
  const isStatusInRange = status >= 200 && status <= 599;
  const hasNullBody = method === "HEAD" || NULL_BODY_STATUSES.has(status);
  const isBodyDiscarded = !isStatusInRange || hasNullBody;

  if (isBodyDiscarded) {
    body.cancel().catch(() => {});
  }

  if (!isStatusInRange) {
    throw new TypeError(`Upstream answered with status ${status}`);
  }

  return new Response(hasNullBody ? null : body, { status, headers });
}

export function installFetchShim() {
  const originalFetch = window.fetch.bind(window);
  window.__originalFetch = originalFetch;

  // ★ 排障：原生 fetch 的失败也要现形（NetworkError 可能来自绕过包装的内部调用）
  window.__probeNativeFetch = async function (input, init) {
    try {
      const r = await originalFetch(input, init);
      if (!r.ok) {
        console.error("[shim:fetch] native !ok " + r.status + " " + redactUrl(String(typeof input === "string" ? input : (input && input.url) || input)));
      }
      return r;
    } catch (e) {
      console.error("[shim:fetch] native THREW " + redactUrl(String(typeof input === "string" ? input : (input && input.url) || input)) + " : " + (e && e.message));
      throw e;
    }
  };

  window.fetch = async function (input, init) {
    let url;

    if (typeof input === "string") {
      url = input;
    } else if (input instanceof URL) {
      url = input.href;
    } else if (input instanceof Request) {
      url = input.url;
    } else {
      url = String(input);
    }

    // Obsidian 1.13+ 请求 app://obsidian.md/...（Electron 自定义协议读自带资源）。
    // 不让它们走跨域代理（server 代理只认 http/https 会 400 → NetworkError 断启动链）。
    // 直接改写成同源路径：app://obsidian.md/xxx → /xxx（server 静态目录本来就伺服 obsidian-assets）。
    if (url.startsWith("app://obsidian.md/")) {
      const rel = url.slice("app://obsidian.md".length).split("?")[0];
      console.log("[shim:fetch] app:// rewritten to same-origin:", rel);
      return originalFetch(rel, init);
    }

    if (isSameOrigin(url) || isDirectFetchHost(url)) {
      // ★ 排障：同源透传也打结果——NetworkError 移位到这里了，必须看到哪个 URL 炸
      return originalFetch(input, init).then(
        (r) => {
          if (!r.ok) {
            console.error("[shim:fetch] SAME-ORIGIN !ok " + r.status + " " + redactUrl(url));
          }
          return r;
        },
        (e) => {
          console.error("[shim:fetch] SAME-ORIGIN THREW " + redactUrl(url) + " : " + (e && e.message));
          throw e;
        }
      );
    }

    // Cross-origin. route through server proxy
    const method = (
      init?.method || (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    const headers = {};

    if (init?.headers) {
      const h =
        init.headers instanceof Headers
          ? init.headers
          : new Headers(init.headers);
      h.forEach((val, key) => {
        headers[key] = val;
      });
    } else if (input instanceof Request) {
      input.headers.forEach((val, key) => {
        headers[key] = val;
      });
    }

    for (const [name, value] of Object.entries(desktopHeaders())) {
      if (!hasHeader(headers, name)) {
        headers[name] = value;
      }
    }

    const request = new Request(input, init);
    const { signal } = request;

    if (signal.aborted) {
      throw signal.reason;
    }

    const derivedContentType = request.headers.get("content-type");

    if (derivedContentType && !hasHeader(headers, "content-type")) {
      headers["content-type"] = derivedContentType;
    }

    let result;

    try {
      const body = await readRequestBody(request, init?.body);

      console.log(
        "[shim:fetch] Proxying cross-origin:",
        method,
        redactUrl(url),
      );
      result = await openProxyStream({ url, method, headers, body, signal });
    } catch (e) {
      if (signal.aborted) {
        throw signal.reason;
      }

      throw new TypeError(e.message || "Failed to fetch");
    }

    return toResponse(result, request.method);
  };
}
