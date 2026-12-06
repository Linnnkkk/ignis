"use strict";

// The local service listens on loopback for the app's own WebView. A web page
// anywhere on the device (system browser, the web viewer) can still reach
// loopback: through DNS rebinding (its own hostname resolving to 127.0.0.1) it
// could read the API, and WebSockets ignore the same-origin policy entirely.
// On the local listener only, require a loopback Host, and for WebSockets an
// Origin that is this very service (native clients send no Origin). The LAN
// and public listeners run on other ports and keep their own checks.

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);
const LOOPBACK_BINDS = new Set(["127.0.0.1", "::1", "localhost"]);

function hostnameOf(host) {
  if (typeof host !== "string" || host === "") return "";
  const value = host.trim().toLowerCase();
  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    return end === -1 ? "" : value.slice(0, end + 1);
  }
  return value.split(":")[0];
}

function createLocalHostGuard({ host, port }) {
  const enabled = LOOPBACK_BINDS.has(String(host)) && Number(port) > 0;
  const localPort = Number(port);

  function onLocalListener(req) {
    return enabled && req.socket && req.socket.localPort === localPort;
  }

  function hostAllowed(req) {
    return !onLocalListener(req) || LOOPBACK_HOSTNAMES.has(hostnameOf(req.headers.host));
  }

  function upgradeAllowed(req) {
    if (!onLocalListener(req)) return true;
    if (!hostAllowed(req)) return false;
    const origin = req.headers.origin;
    if (origin === undefined) return true;
    return typeof origin === "string" &&
      origin.toLowerCase() === `http://${String(req.headers.host).trim().toLowerCase()}`;
  }

  function middleware(req, res, next) {
    if (hostAllowed(req)) return next();
    res.status(403).json({ error: "Host not allowed" });
  }

  return { middleware, upgradeAllowed, hostAllowed };
}

module.exports = { createLocalHostGuard, hostnameOf };
