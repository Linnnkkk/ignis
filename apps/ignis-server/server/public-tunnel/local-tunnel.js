// Cloudflare Quick Tunnel inside the app: cloudflared runs in-process as the
// libvtunnel.so linked binding (see Vitreus node_embed.cpp), so the device gets a
// trycloudflare.com address without any server, account, DNS record or certificate.
const { rmSync } = require("node:fs");
const http = require("node:http");
const net = require("node:net");

function tunnelBinding() {
  try {
    const binding = process._linkedBinding("vitreus_tunnel");
    return binding.running() >= 0 ? binding : null;
  } catch {
    return null;
  }
}

const delay = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
});

function get(url, timeout) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => { if (chunks.length < 16) chunks.push(chunk); });
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

// Start cloudflared for a loopback origin and resolve to its public HTTPS origin once
// cloudflared has registered with the edge. Throws on failure; the caller stops the binding.
async function startLocalTunnel(binding, localOrigin, signal, logFile) {
  const deadline = Date.now() + 45_000;
  if (logFile) {
    // One session's log only, for diagnosing failures on the device.
    rmSync(logFile, { force: true });
  }
  for (let attempt = 1; ; attempt++) {
    try {
      return await startOnce(binding, localOrigin, signal, logFile, deadline);
    } catch (error) {
      // trycloudflare.com intermittently refuses new tunnels (429); cloudflared then
      // exits on its own. Ask again a few times before reporting failure.
      if (signal?.aborted || attempt >= START_ATTEMPTS || binding.running() === 1 ||
          Date.now() + RETRY_DELAY_MS > deadline) throw error;
      await delay(RETRY_DELAY_MS, signal);
    }
  }
}

const START_ATTEMPTS = 3;
const RETRY_DELAY_MS = 3000;

async function startOnce(binding, localOrigin, signal, logFile, deadline) {
  for (let i = 0; binding.running() === 1; i++) {
    if (i >= 50) throw new Error("Previous tunnel did not stop");
    await delay(100, signal);
  }
  const metrics = `http://127.0.0.1:${await freePort()}`;
  const args = [
    "tunnel", "--no-autoupdate", "--protocol", "http2", "--grace-period", "1s",
    "--metrics", metrics.slice("http://".length), "--url", localOrigin,
  ];
  if (logFile) args.push("--logfile", logFile);
  if (binding.start(args.join("\x1f")) !== 0) throw new Error("Tunnel did not start");

  let origin;
  while (!origin) {
    if (Date.now() > deadline || binding.running() !== 1) throw new Error("Tunnel did not register");
    await delay(500, signal);
    try {
      const ready = await get(`${metrics}/ready`, 2000);
      if (ready.status !== 200) continue;
      const hostname = JSON.parse((await get(`${metrics}/quicktunnel`, 2000)).body).hostname;
      if (/^[a-z0-9-]+\.trycloudflare\.com$/.test(hostname)) origin = `https://${hostname}`;
    } catch {}
  }
  // No self-probe through the public URL: the device's own DNS may not resolve
  // trycloudflare.com even though visitors elsewhere can.
  return origin;
}

module.exports = { tunnelBinding, startLocalTunnel };
