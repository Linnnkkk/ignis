const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { test } = require("node:test");
const { WebSocket, WebSocketServer } = require("ws");
const { setCredentials } = require("./digest-auth");
const { listenPublicIngress } = require("./public-ingress");
const { redirectServiceVault } = require("./service-vaults");
const express = require("express");

function md5(text) {
  return createHash("md5").update(text).digest("hex");
}

function digest(challenge, path, count) {
  const { realm, nonce } = Object.fromEntries(Array.from(challenge.matchAll(/(realm|nonce)="([^"]+)"/g),
    ([, name, value]) => [name, value]));
  const nc = count.toString(16).padStart(8, "0");
  const response = md5(`${md5(`test:${realm}:test-password`)}:${nonce}:${nc}:example:auth:${md5(`GET:${path}`)}`);
  return `Digest username="test", realm="${realm}", nonce="${nonce}", uri="${path}", qop=auth, nc=${nc}, cnonce="example", response="${response}"`;
}

test("isolated origin authenticates loopback callers and blocks privileged routes", async () => {
  let calls = 0;
  const publicOrigin = "https://vitreus.test";
  const wss = new WebSocketServer({ noServer: true });
  wss.on("connection", (socket) => socket.send("synthetic sync"));
  const ingress = await listenPublicIngress({
    app: (_req, res) => { calls++; res.end("synthetic note"); },
    publicOrigin,
    wss,
  });
  const connect = (headers) => new Promise((resolve, reject) => {
    const client = new WebSocket(ingress.localOrigin.replace("http:", "ws:") + "/ws?vault=test", { headers });
    client.once("error", reject);
    client.once("message", (message) => { client.close(); resolve(String(message)); });
  });
  const local = (path, headers) => fetch(ingress.localOrigin + path, { headers });
  const note = "/api/fs/readFile?vault=test&path=note.md";
  try {
    assert.equal((await local(note)).status, 403);
    setCredentials("test", "test-password");
    const challenge = await local(note, { "Sec-Fetch-Site": "cross-site" });
    assert.equal(challenge.status, 401);
    const auth = challenge.headers.get("WWW-Authenticate");
    assert.match(auth, /^Digest /);
    assert.equal((await local(note, { Authorization: digest(auth, "/", 1) })).status, 401);
    for (const path of ["/api/admin/lan-share", "/api/proxy", "/%61pi/admin/ai-lan", "/api/fs/../../api/admin/lan-share", "/api/vault/webdav/visibility"]) {
      assert.equal((await local(path, { Authorization: digest(auth, path, 1) })).status, 403, path);
    }
    assert.equal((await local(note, { Origin: "https://elsewhere.test" })).status, 403);
    const plugins = "/api/plugins";
    assert.equal((await local(plugins)).status, 401);
    for (const path of [plugins, plugins + "/test/enable"]) {
      assert.equal((await fetch(ingress.localOrigin + path, { method: "POST" })).status, 403);
    }
    assert.equal(calls, 0);
    const success = await local(note, { Authorization: digest(auth, note, 1), Origin: publicOrigin });
    assert.equal(success.status, 200);
    assert.equal(await success.text(), "synthetic note");
    const session = success.headers.get("Set-Cookie");
    assert.match(session, /^__Host-vitreus-sync=.*; Secure; HttpOnly; SameSite=Strict$/);
    const cookie = session.split(";", 1)[0];
    await assert.rejects(connect({ Origin: publicOrigin }), /401/);
    await assert.rejects(connect({ Origin: "https://elsewhere.test", Cookie: cookie }), /403/);
    await assert.rejects(connect({ Origin: publicOrigin, Cookie: cookie + "abc" }), /401/);
    assert.equal(await connect({ Origin: publicOrigin, Cookie: cookie }), "synthetic sync");
    assert.equal(calls, 1);
    assert.equal((await local(note, { Authorization: digest(auth, note, 1) })).status, 401);
    assert.equal((await local(plugins, { Authorization: digest(auth, plugins, 2) })).status, 200);
    assert.equal(calls, 2);
  } finally {
    setCredentials(null, null);
    ingress.close();
  }
});

test("authenticated browser entry opens the selected server vault", async () => {
  const app = express();
  app.get("/", redirectServiceVault({ resolve: () => "fixture vault" }), (_req, res) => res.send("workspace"));
  const ingress = await listenPublicIngress({ app, publicOrigin: "https://vitreus.test" });
  setCredentials("test", "test-password");
  try {
    const url = ingress.localOrigin + "/";
    const challenge = await fetch(url);
    assert.equal(challenge.status, 401);
    const options = { redirect: "manual", headers: {
      Authorization: digest(challenge.headers.get("WWW-Authenticate"), "/", 1),
    } };
    const response = await fetch(url, options);
    assert.equal(response.status, 302);
    assert.equal(response.headers.get("Location"), "/?vault=fixture+vault");
  } finally {
    setCredentials(null, null);
    ingress.close();
  }
});

test("signed-in visitors report page visibility so WebDAV polling follows them", async () => {
  const reached = [];
  const publicOrigin = "https://vitreus.test";
  const ingress = await listenPublicIngress({
    app: (req, res) => { reached.push(`${req.method} ${req.url}`); res.end("{}"); },
    publicOrigin,
    wss: new WebSocketServer({ noServer: true }),
  });
  const path = "/api/vault/webdav/visibility";
  const post = (target, headers = {}) => fetch(ingress.localOrigin + target, {
    method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: "{}",
  });
  try {
    setCredentials("test", "test-password");
    const challenge = await post(path);
    assert.equal(challenge.status, 401);
    const { realm, nonce } = Object.fromEntries(Array.from(challenge.headers.get("WWW-Authenticate")
      .matchAll(/(realm|nonce)="([^"]+)"/g), ([, name, value]) => [name, value]));
    const response = md5(`${md5(`test:${realm}:test-password`)}:${nonce}:00000001:example:auth:${md5(`POST:${path}`)}`);
    const authorization = `Digest username="test", realm="${realm}", nonce="${nonce}", uri="${path}", qop=auth, nc=00000001, cnonce="example", response="${response}"`;
    assert.equal((await post(path, { Authorization: authorization, Origin: publicOrigin })).status, 200);
    assert.deepEqual(reached, [`POST ${path}`]);
    for (const other of ["/api/vault/webdav", "/api/vault/webdav/visibility/x", "/api/vault/webdav/connect"]) {
      assert.equal((await post(other)).status, 403, other);
    }
    assert.equal((await post(path, { "Sec-Fetch-Site": "cross-site" })).status, 403);
  } finally {
    setCredentials(null, null);
    ingress.close();
  }
});
