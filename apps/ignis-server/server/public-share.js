const { listenPublicIngress } = require("./public-ingress");

function setupPublicShare(app, wss, localServer, isSharing) {
  let active;

  function stop() {
    const session = active;
    active = undefined;
    if (session) {
      session.abort.abort();
      clearTimeout(session.retry);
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
    const relayUrl = process.env.VITREUS_PUBLIC_RELAY_URL;
    const credential = process.env.VITREUS_PUBLIC_RELAY_CREDENTIAL;
    if (!relayUrl || !credential) return res.sendStatus(503);
    let url;
    try {
      url = new URL(relayUrl);
    } catch {
      return res.sendStatus(503);
    }
    if (url.protocol !== "https:" || url.origin !== relayUrl.replace(/\/$/, "") ||
        !/^[A-Za-z0-9_-]{43,128}$/.test(credential)) {
      return res.sendStatus(503);
    }
    const session = { abort: new AbortController(), url: url.origin };
    active = session;
    try {
      session.ingress = await listenPublicIngress({ app, wss, publicOrigin: url.origin });
      if (session.abort.signal.aborted) {
        session.ingress.close();
        return res.sendStatus(409);
      }
      const { connectPublicTunnel } = await import("./public-tunnel/connector.mjs");
      const options = {
        relayUrl: url.origin,
        credential,
        localOrigin: session.ingress.localOrigin,
        signal: session.abort.signal,
      };
      let retryDelay = 1000;
      const reconnect = () => {
        if (active !== session) return;
        session.connected = false;
        session.retry = setTimeout(() => { void connect().catch(reconnect); }, retryDelay);
        retryDelay = Math.min(retryDelay * 2, 30_000);
      };
      const connect = async () => {
        const connection = await connectPublicTunnel(options);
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
      if (active === session) stop();
      return res.sendStatus(session.ingress ? 502 : 503);
    }
  });
  return { stop };
}

module.exports = { setupPublicShare };
