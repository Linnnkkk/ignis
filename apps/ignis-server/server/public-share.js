const { randomBytes } = require("node:crypto");
const { open } = require("node:fs/promises");
const { request } = require("node:https");
const { join } = require("node:path");
const { listenPublicIngress } = require("./public-ingress");
const { startLocalTunnel, tunnelBinding } = require("./public-tunnel/local-tunnel");

async function readRelayConfig(dataRoot) {
  const relayUrl = process.env.VITREUS_PUBLIC_RELAY_URL;
  const credential = process.env.VITREUS_PUBLIC_RELAY_CREDENTIAL;
  if (relayUrl !== undefined || credential !== undefined) return { relayUrl, credential };

  const file = await open(join(dataRoot, "public-relay.json"), "r").catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!file) return null;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 2048) throw new Error("Invalid relay configuration file");
    const buffer = Buffer.alloc(2049);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead > 2048) throw new Error("Invalid relay configuration file");
    const config = JSON.parse(buffer.toString("utf8", 0, bytesRead));
    if (!config || typeof config !== "object" || Array.isArray(config)) {
      throw new Error("Invalid relay configuration file");
    }
    // An emptied file ({}) means no private relay.
    if (config.relayUrl === undefined && config.credential === undefined) return null;
    return config;
  } finally {
    await file.close();
  }
}

function postAllocation(url, credential, signal) {
  return new Promise((resolve, reject) => {
    const req = request(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${credential}`, "Content-Length": "0" },
      signal,
      timeout: 4000,
    }, (res) => {
      const chunks = [];
      let size = 0;
      res.on("data", (chunk) => {
        size += chunk.length;
        if (size > 2048) req.destroy(new Error("Invalid relay allocation"));
        else chunks.push(chunk);
      });
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("Relay allocation timed out")));
    req.on("error", reject);
    req.end();
  });
}

async function requestManagedRelay(origin, credential, signal) {
  const provider = new URL(origin);
  if (provider.protocol !== "https:" || provider.origin !== origin) throw new Error("Invalid relay provider");
  // node:https rather than fetch: fetch hung without honouring its abort signal on device.
  const { status, body } = await postAllocation(new URL("/api/v1/shares", provider), credential, signal);
  if (status !== 201) throw new Error("Relay allocation failed");
  const config = JSON.parse(body.toString("utf8"));
  const relay = new URL(config.relayUrl);
  const suffix = `.${provider.hostname}`;
  if (!relay.hostname.endsWith(suffix) || relay.port !== provider.port ||
      !/^[a-f0-9]{32}$/.test(relay.hostname.slice(0, -suffix.length))) {
    throw new Error("Invalid managed relay origin");
  }
  return { relayUrl: config.relayUrl, credential };
}

function setupPublicShare(app, wss, localServer, isSharing, dataRoot) {
  const managedCredential = randomBytes(32).toString("base64url");
  let active;

  function stop() {
    const session = active;
    active = undefined;
    if (session) {
      session.abort.abort();
      clearTimeout(session.retry);
      clearInterval(session.watch);
      session.tunnel?.stop();
      session.ingress?.close();
    }
  }

  function status() {
    return { enabled: Boolean(active), running: Boolean(active?.connected), url: active?.connected ? active.url : "" };
  }

  function isLocal(req, res, next) {
    if (req.socket.localPort !== localServer.address()?.port || req.headers.origin !== undefined ||
        !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress)) {
      return res.sendStatus(403);
    }
    next();
  }

  app.get("/api/admin/public-share", isLocal, (_req, res) => res.json(status()));
  app.post("/api/admin/public-share", isLocal, async (req, res) => {
    const { action } = req.body || {};
    if (action === "disable") {
      stop();
      return res.json(status());
    }
    if (action !== "enable") return res.sendStatus(400);
    if (active || !isSharing()) return res.sendStatus(409);
    const session = { abort: new AbortController() };
    active = session;
    let requestingManagedRelay = false;
    let relayConfigured = false;
    try {
      const config = await readRelayConfig(dataRoot);
      const provider = process.env.VITREUS_PUBLIC_RELAY_PROVIDER;
      // A private relay file wins; otherwise the app runs its own Quick Tunnel.
      const tunnel = config === null ? tunnelBinding() : null;
      requestingManagedRelay = config === null && !tunnel && Boolean(provider);
      const signal = session.abort.signal;
      signal.throwIfAborted();
      const { connectPublicTunnel } = await import("./public-tunnel/connector.mjs");
      let retryDelay = 1000;
      const reconnect = () => {
        if (active !== session) return;
        session.connected = false;
        session.retry = setTimeout(() => { void connect().catch(reconnect); }, retryDelay);
        retryDelay = Math.min(retryDelay * 2, 30_000);
      };
      const connectLocalTunnel = async () => {
        relayConfigured = true;
        session.tunnel = tunnel;
        session.ingress ??= await listenPublicIngress({ app, wss, publicOrigin: () => session.url });
        try {
          const url = await startLocalTunnel(tunnel, session.ingress.localOrigin, signal, join(dataRoot, "cloudflared.log"));
          if (active !== session) return;
          session.url = url;
        } catch (error) {
          tunnel.stop();
          throw error;
        }
        session.connected = true;
        retryDelay = 1000;
        // cloudflared exits on its own when it loses the edge for good: start a new tunnel.
        session.watch = setInterval(() => {
          if (tunnel.running() === 1) return;
          clearInterval(session.watch);
          reconnect();
        }, 5000);
      };
      const connect = async () => {
        if (tunnel) return connectLocalTunnel();
        const settings = requestingManagedRelay ? await requestManagedRelay(provider, managedCredential, signal) : config;
        signal.throwIfAborted();
        const { relayUrl, credential } = settings ?? {};
        const url = new URL(relayUrl);
        if (url.protocol !== "https:" || typeof relayUrl !== "string" ||
            url.origin !== relayUrl.replace(/\/$/, "") || typeof credential !== "string" ||
            !/^[A-Za-z0-9_-]{43,128}$/.test(credential)) {
          throw new Error("Invalid relay configuration");
        }
        relayConfigured = true;
        if (session.url !== url.origin) {
          const ingress = await listenPublicIngress({ app, wss, publicOrigin: url.origin });
          if (signal.aborted) {
            ingress.close();
            signal.throwIfAborted();
          }
          session.ingress?.close();
          session.ingress = ingress;
          session.url = url.origin;
        }
        const connection = await connectPublicTunnel({
          relayUrl: url.origin, credential, localOrigin: session.ingress.localOrigin, signal,
        });
        if (active !== session) {
          connection.close();
          return;
        }
        session.connected = true;
        retryDelay = 1000;
        void connection.closed.then(reconnect);
      };
      await connect();
      return active === session ? res.json(status()) : res.sendStatus(409);
    } catch {
      if (active !== session) return res.sendStatus(409);
      stop();
      if (!relayConfigured && !requestingManagedRelay) {
        return res.status(503).json({ ...status(), error: "relay-not-configured" });
      }
      return res.status(502).json({ ...status(), error: "relay-unavailable" });
    }
  });
  return { stop };
}

module.exports = { setupPublicShare };
