const http = require("node:http");
const { createHmac, randomBytes, timingSafeEqual } = require("node:crypto");
const { createDigestAuth } = require("./digest-auth");

const publicRequests = new WeakSet();
const isPublicRequest = (request) => publicRequests.has(request);

const VAULT_ROUTES = new Set(["list", "info", "refresh"]);
const FS_ROUTES = new Set([
  "access", "appendfile", "batch-read", "copyfile", "download", "download-zip",
  "mkdir", "readfile", "rename", "rm", "rmdir", "stat", "tree", "unlink", "utimes",
  "writefile", "writefilechunk",
]);

function publicPath(url) {
  const encoded = url.split("?", 1)[0];
  if (!encoded.startsWith("/") || /%(?:2f|5c)/i.test(encoded)) return null;
  try {
    const path = decodeURIComponent(encoded);
    if (/[\\\x00-\x1f\x7f]/.test(path) || path.includes("//") ||
        path.split("/").some((segment) => segment === "." || segment === "..")) return null;
    return path;
  } catch {
    return null;
  }
}

function canServe(path, method) {
  if (!path) return false;
  const [, prefix, group, operation, ...rest] = path.toLowerCase().split("/");
  if (prefix === "api") {
    if (group === "fs") return FS_ROUTES.has(operation) && rest.length === 0;
    if (group === "vault") {
      // Visitors report page visibility so a WebDAV vault keeps polling while they read it.
      if (operation === "webdav") return method === "POST" && rest.length === 1 && rest[0] === "visibility";
      return VAULT_ROUTES.has(operation) && rest.length === 0;
    }
    return ["bootstrap", "plugins", "version"].includes(group) && !operation && rest.length === 0 &&
      (method === "GET" || method === "HEAD");
  }
  if (prefix === "admin" || prefix === "ws") return false;
  return method === "GET" || method === "HEAD";
}

function allowsOrigin(req, publicOrigin) {
  if (!["GET", "HEAD"].includes(req.method) && req.headers["sec-fetch-site"] === "cross-site") return false;
  return !req.headers.origin || req.headers.origin === publicOrigin;
}

// publicOrigin may be a function when the address is only known after the tunnel starts.
const originOf = (publicOrigin) => (typeof publicOrigin === "function" ? publicOrigin() : publicOrigin);

// Bind an isolated listener for the connector. The normal local server trusts
// loopback; only the authenticated, shared routes may enter it from here.
async function listenPublicIngress({ app, wss, publicOrigin }) {
  const authorize = createDigestAuth({ publicIngress: true });
  const wsKey = randomBytes(32);
  const wsCookie = "__Host-vitreus-sync";
  const wsLifetime = 12 * 60 * 60;
  const sockets = new Set();

  function sign(expires) {
    return createHmac("sha256", wsKey).update(String(expires)).digest("hex");
  }

  function hasSyncSession(req) {
    const cookie = req.headers.cookie?.split(/;\s*/).find((value) => value.startsWith(wsCookie + "="));
    const match = cookie?.slice(wsCookie.length + 1).match(/^(\d{10})\.([a-f0-9]{64})$/);
    return !!match && Number(match[1]) > Date.now() / 1000 &&
      timingSafeEqual(Buffer.from(match[2], "hex"), Buffer.from(sign(match[1]), "hex"));
  }
  function guard(req, res, next) {
    // Vault files (images, attachments) carry ETag/Last-Modified: let the visitor's
    // browser keep them and revalidate, so an unchanged file costs a 304 instead of
    // a full download over the tunnel. "private" keeps them out of shared caches.
    res.setHeader("Cache-Control", publicPath(req.url)?.startsWith("/vault-files/")
      ? "private, no-cache" : "private, no-store");
    authorize(req, {
      set(name, value) { res.setHeader(name, value); },
      status(status) {
        res.statusCode = status;
        return { send: (body) => res.end(body) };
      },
    }, next);
  }

  const server = http.createServer({ maxHeaderSize: 16384 }, (req, res) => {
    if (!canServe(publicPath(req.url), req.method) || !allowsOrigin(req, originOf(publicOrigin))) {
      res.writeHead(403).end();
      return;
    }
    guard(req, res, () => {
      // WebSocket handshakes may not reuse the browser's HTTP Digest credentials.
      if (!hasSyncSession(req)) {
        const expires = Math.floor(Date.now() / 1000) + wsLifetime;
        res.appendHeader("Set-Cookie", `${wsCookie}=${expires}.${sign(expires)}; Max-Age=${wsLifetime}; Path=/; Secure; HttpOnly; SameSite=Strict`);
      }
      publicRequests.add(req);
      app(req, res);
    });
  });
  server.maxRequestsPerSocket = 1;
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.on("upgrade", (req, socket, head) => {
    if (publicPath(req.url) !== "/ws" || req.headers.origin !== originOf(publicOrigin)) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    const response = new http.ServerResponse(req);
    response.shouldKeepAlive = false;
    response.assignSocket(socket);
    response.on("finish", () => socket.end());
    const upgrade = () => {
      response.detachSocket(socket);
      wss.handleUpgrade(req, socket, head, (session) => wss.emit("connection", session, req));
    };
    if (hasSyncSession(req)) upgrade();
    else guard(req, response, upgrade);
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  return {
    localOrigin: `http://127.0.0.1:${server.address().port}`,
    close() {
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}

module.exports = { listenPublicIngress, isPublicRequest };
