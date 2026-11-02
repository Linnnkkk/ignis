// Read-only boot workload against a real WebDAV server, comparing the backend
// without a mirror (old) to a cold and a warm launch with the local mirror.
//
//   node tools/webdav-mirror-bench-145.cjs <vault-url> <cred-file>
//
// cred-file: two lines, username then password (kept outside the repo).
// Only PROPFIND and GET are issued. Bytes are response bodies + headers as
// received by Node; TLS overhead is not included.
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const https = require("https");

const [, , vaultUrl, credFile] = process.argv;
if (!vaultUrl || !credFile) {
  console.error("usage: node tools/webdav-mirror-bench-145.cjs <vault-url> <cred-file>");
  process.exit(2);
}
const [username, password] = fs.readFileSync(credFile, "utf8").split("\n").map((s) => s.trim());

const meter = { requests: 0, bytes: 0, byMethod: {} };
for (const mod of [http, https]) {
  const original = mod.request;
  mod.request = function patched(...args) {
    const req = original.apply(this, args);
    const opts = typeof args[0] === "object" && !(args[0] instanceof URL) ? args[0] : args[1] || {};
    const method = (opts.method || "GET").toUpperCase();
    if (method !== "GET" && method !== "PROPFIND") throw new Error("benchmark is read-only; refused " + method);
    meter.requests++;
    meter.byMethod[method] = (meter.byMethod[method] || 0) + 1;
    req.on("response", (res) => {
      meter.bytes += JSON.stringify(res.headers).length;
      res.on("data", (c) => { meter.bytes += c.length; });
    });
    return req;
  };
}

const { WebdavBackend } = require("../apps/ignis-server/server/webdav/backend.js");

function reset() {
  meter.requests = 0;
  meter.bytes = 0;
  meter.byMethod = {};
}

// What a launch reads: the tree, every enabled plugin's boot files (with the
// stat the readFile route performs first), config JSON, and every note.
async function bootWorkload(backend, { snapshotBoot }) {
  const t0 = Date.now();
  const listed = snapshotBoot && backend.canServeSnapshot() ? backend.snapshotListing() : await backend.listTree();
  const treeMs = Date.now() - t0;
  const live = snapshotBoot && listed.stats?.mode === "snapshot" ? backend.listTree() : null;
  const files = Object.entries(listed.tree).filter(([, m]) => m.type === "file").map(([rel]) => rel);
  const boot = files.filter((rel) =>
    /^\.obsidian\/[^/]+\.json$/.test(rel) ||
    /^\.obsidian\/plugins\/[^/]+\/(main\.js|styles\.css|manifest\.json|data\.json)$/.test(rel));
  const notes = files.filter((rel) => /\.md$/i.test(rel) && !rel.startsWith(".obsidian/") && !rel.startsWith(".trash/"));
  let i = 0;
  const queue = [...boot, ...notes];
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (i < queue.length) {
      const rel = queue[i++];
      await backend.stat(rel);
      await backend.readFile(rel);
    }
  }));
  const readyMs = Date.now() - t0;
  if (live) await live;
  if (backend.mirror) await backend.mirror.flush();
  return { treeMs, readyMs, files: queue.length, ...snapshotMeter() };
}

function snapshotMeter() {
  return { requests: meter.requests, byMethod: { ...meter.byMethod }, MB: +(meter.bytes / 1048576).toFixed(2) };
}

(async () => {
  const opts = { username, password, insecure: true, timeout: 30000 };
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "vt-mirror-bench-"));

  reset();
  const old = await bootWorkload(new WebdavBackend(vaultUrl, opts), { snapshotBoot: false });
  reset();
  const cold = await bootWorkload(new WebdavBackend(vaultUrl, { ...opts, cacheDir }), { snapshotBoot: true });
  reset();
  const warm = await bootWorkload(new WebdavBackend(vaultUrl, { ...opts, cacheDir }), { snapshotBoot: true });

  // One idle poll is a full listTree; measure it once.
  reset();
  const pollStart = Date.now();
  await new WebdavBackend(vaultUrl, opts).listTree();
  const poll = { ms: Date.now() - pollStart, ...snapshotMeter() };

  const scansPerHour = (intervalMs) => 3600000 / (intervalMs + poll.ms);
  // New schedule while visible and idle: 10,20,40,80,160 s, then every 300 s.
  let t = 0, n = 0, wait = 10000;
  while (t < 3600000) { t += wait + poll.ms; n++; wait = Math.min(300000, wait * 2); }

  const out = {
    measuredAt: new Date().toISOString(),
    oldLaunch: old, newColdLaunch: cold, newWarmLaunch: warm, onePoll: poll,
    idleHourMB: {
      old5sFixed: +(scansPerHour(5000) * poll.MB).toFixed(1),
      newVisibleBackoff: +(n * poll.MB).toFixed(1),
      newHidden: 0,
    },
    cacheDirMB: +(fs.readdirSync(path.join(cacheDir, "blobs")).reduce((a, f) => a + fs.statSync(path.join(cacheDir, "blobs", f)).size, 0) / 1048576).toFixed(2),
  };
  console.log(JSON.stringify(out, null, 2));
  fs.rmSync(cacheDir, { recursive: true, force: true });
  for (const agent of [https.globalAgent, http.globalAgent]) agent.destroy();
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
