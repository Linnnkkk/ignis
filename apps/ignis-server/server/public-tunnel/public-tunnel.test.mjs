import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import dns from 'node:dns';
import nodeTls from 'node:tls';
import express from 'express';
import { setupPublicShare } from '../public-share.js';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { Agent, request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { connectPublicTunnel } from './connector.mjs';
import { createManagedPublicRelay, createPublicTunnelRelay } from './relay.mjs';
import { tunnelPath, WebSocket, WebSocketServer } from './transport.mjs';

const credential = randomBytes(32).toString('base64url');
const digest = 'Digest username="fixture", realm="Vitreus", nonce="fixture-nonce", uri="/echo?name=a%2Fb", response="fixture"';
const challenge = 'Digest realm="Vitreus", nonce="fixture-nonce", qop="auth"';
const lookup = (hostname, options, callback) => {
  if (!/^(?:[a-f0-9]{32}\.)?vitreus\.test$/.test(hostname)) return callback(new Error('Unexpected test hostname'));
  if (options.all) callback(null, [{ address: '127.0.0.1', family: 4 }]);
  else callback(null, '127.0.0.1', 4);
};

function createCertificate() {
  const directory = mkdtempSync(join(tmpdir(), 'vitreus-loopback-'));
  const key = join(directory, 'key.pem');
  const cert = join(directory, 'cert.pem');
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=vitreus.test', '-addext', 'subjectAltName=DNS:vitreus.test,DNS:*.vitreus.test', '-keyout', key, '-out', cert],
    { stdio: 'ignore' });
    return { key: readFileSync(key), cert: readFileSync(cert) };
  } finally {
    rmSync(directory, { recursive: true });
  }
}

async function listen(server, port = 0) {
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function reservePort() {
  const server = createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function hashBody(body) {
  const hash = createHash('sha256');
  for await (const chunk of body) hash.update(chunk);
  return hash.digest('hex');
}

async function readBody(body) {
  const chunks = [];
  for await (const chunk of body) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

async function fixture(t, options = {}) {
  const tls = options.tls ?? createCertificate();
  const port = await reservePort();
  const publicOrigin = `https://vitreus.test:${port}`;
  const local = createServer();
  const localPort = await listen(local);
  const relay = createPublicTunnelRelay({ publicOrigin, credential, tls, ...options.relay });
  await listen(relay, port);
  let connector;
  t.after(async () => {
    connector?.close();
    relay.closeTunnel();
    await connector?.closed;
    local.closeAllConnections();
    relay.closeAllConnections();
    await Promise.all([local, relay].map((server) => new Promise((resolve) => server.close(resolve))));
  });
  return {
    local,
    publicOrigin,
    publicHost: `vitreus.test:${port}`,
    connect(config) {
      return connectPublicTunnel({
        relayUrl: publicOrigin, localOrigin: `http://127.0.0.1:${localPort}`, credential,
        ca: tls.cert, lookup, ...config,
      }).then((connection) => {
        connector = connection;
        return connection;
      });
    },
    request(path, opts = {}, body) {
      const client = request(`${publicOrigin}${path}`, { ca: tls.cert, lookup, ...opts });
      const response = once(client, 'response').then(([message]) => message);
      if (body) body.pipe(client);
      else client.end();
      return { client, response };
    },
    openWebSocket(path, { protocols = [], ...config } = {}) {
      return new WebSocket(`${publicOrigin.replace('https:', 'wss:')}${path}`, protocols, {
        ca: tls.cert, lookup, ...config,
      });
    },
  };
}

const tls = createCertificate();

test('managed HTTPS relay allocates isolated addresses and reclaims unused capacity', { timeout: 8000 }, async (t) => {
  const port = await reservePort();
  const publicOrigin = `https://vitreus.test:${port}`;
  const relay = createManagedPublicRelay({ publicOrigin, tls });
  await listen(relay, port);
  const connections = [];
  const origins = [];
  t.after(async () => {
    for (const connection of connections) connection.close();
    relay.closeTunnel();
    await Promise.all(connections.map((connection) => connection.closed));
    await Promise.all([relay, ...origins].map((server) => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    }));
  });

  async function visit(url, options) {
    const client = request(url, { ca: tls.cert, lookup, ...options });
    const received = once(client, 'response');
    client.end();
    const [response] = await received;
    return { status: response.statusCode, headers: response.headers, body: await readBody(response) };
  }
  const allocate = (secret = randomBytes(32).toString('base64url'), headers) =>
    visit(`${publicOrigin}/api/v1/shares`, { method: 'POST', headers: { Authorization: `Bearer ${secret}`, ...headers } });
  assert.equal((await allocate(undefined, { Origin: 'https://unrelated.test' })).status, 400);
  assert.equal((await allocate('invalid')).status, 401);
  const leases = [];
  for (let i = 0; i < 3; i++) {
    const credential = randomBytes(32).toString('base64url');
    const result = await allocate(credential);
    assert.equal(result.status, 201);
    assert.equal(result.headers['cache-control'], 'private, no-store');
    const lease = JSON.parse(result.body);
    assert.equal(lease.credential, undefined);
    assert.match(new URL(lease.relayUrl).hostname, /^[a-f0-9]{32}\.vitreus\.test$/);
    leases.push({ ...lease, credential });
  }
  assert.equal(new Set(leases.map((lease) => lease.relayUrl)).size, 3);
  assert.equal(new Set(leases.map((lease) => lease.credential)).size, 3);
  assert.equal((await allocate()).status, 429);

  const [first, second, unused] = leases;
  async function connect(lease, body) {
    const origin = createServer((_, res) => res.end(body));
    origins.push(origin);
    const localPort = await listen(origin);
    const connection = await connectPublicTunnel({ ...lease, lookup, ca: tls.cert,
      localOrigin: `http://127.0.0.1:${localPort}` });
    connections.push(connection);
    return connection;
  }
  await assert.rejects(connect({ ...second, credential: first.credential }, 'wrong device'), /401/);
  const firstConnection = await connect(first, 'first device');
  await connect(second, 'second device');
  assert.equal((await visit(first.relayUrl)).body, 'first device');
  assert.equal((await visit(second.relayUrl)).body, 'second device');
  const wrongHost = await visit(first.relayUrl, {
    servername: new URL(first.relayUrl).hostname, headers: { Host: new URL(second.relayUrl).host },
  });
  assert.equal(wrongHost.status, 421);

  const clockStart = Date.now();
  const clock = t.mock.method(Date, 'now', () => clockStart + 121_000);
  try {
    assert.equal((await allocate()).status, 201);
    assert.equal((await visit(unused.relayUrl)).status, 404);
    assert.equal((await visit(second.relayUrl)).body, 'second device');
  } finally {
    clock.mock.restore();
  }
  firstConnection.close();
  await firstConnection.closed;
  for (let i = 0; i < 20; i++) {
    if ((await visit(first.relayUrl)).status === 503) break;
    await delay(20);
  }
  assert.equal((await visit(first.relayUrl)).status, 503);
  assert.deepEqual(JSON.parse((await allocate(first.credential)).body), { relayUrl: first.relayUrl });
  await connect(first, 'reopened device');
  assert.equal((await visit(first.relayUrl)).body, 'reopened device');
});

test('an unprovisioned app obtains its managed HTTPS address on first enable', {
  timeout: 8000, skip: !nodeTls.setDefaultCACertificates && 'requires Node 22.19+ for fixture CA configuration',
}, async (t) => {
  const { setCredentials } = await import('../digest-auth.js');
  const dataRoot = mkdtempSync(join(tmpdir(), 'vitreus-managed-app-'));
  const port = await reservePort();
  const publicOrigin = `https://vitreus.test:${port}`;
  let relay = createManagedPublicRelay({ publicOrigin, tls });
  const app = express();
  app.use(express.json());
  app.get('/api/fs/readFile', (_, response) => response.send('synthetic note'));
  const local = createServer(app);
  const wss = new WebSocketServer({ noServer: true });
  const share = setupPublicShare(app, wss, local, () => true, dataRoot);
  const certificates = nodeTls.getCACertificates('default');
  const originalProvider = process.env.VITREUS_PUBLIC_RELAY_PROVIDER;
  const originalLookup = dns.lookup;
  t.mock.method(dns, 'lookup', (hostname, options, callback) => {
    if (hostname === 'vitreus.test' || hostname.endsWith('.vitreus.test')) return lookup(hostname, options, callback);
    return originalLookup(hostname, options, callback);
  });
  t.after(async () => {
    share.stop();
    relay.closeTunnel();
    wss.close();
    setCredentials(null, null);
    nodeTls.setDefaultCACertificates(certificates);
    if (originalProvider === undefined) delete process.env.VITREUS_PUBLIC_RELAY_PROVIDER;
    else process.env.VITREUS_PUBLIC_RELAY_PROVIDER = originalProvider;
    rmSync(dataRoot, { recursive: true });
    await Promise.all([local, relay].map((server) => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    }));
  });
  nodeTls.setDefaultCACertificates([...certificates, tls.cert.toString()]);
  process.env.VITREUS_PUBLIC_RELAY_PROVIDER = publicOrigin;
  setCredentials('synthetic', 'synthetic-password');
  await listen(relay, port);
  const localPort = await listen(local);
  const endpoint = `http://127.0.0.1:${localPort}/api/admin/public-share`;
  const action = (value) => fetch(endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: value }),
  });
  async function enable() {
    const response = await action('enable');
    const state = await response.json();
    assert.equal(response.status, 200, JSON.stringify(state));
    assert.equal(state.running, true);
    assert.match(new URL(state.url).hostname, /^[a-f0-9]{32}\.vitreus\.test$/);
    return state.url;
  }

  const url = await enable();
  const path = '/api/fs/readFile?vault=synthetic&path=note.md';
  const challenge = await fetch(url + path);
  assert.equal(challenge.status, 401);
  await challenge.text();
  const header = challenge.headers.get('www-authenticate');
  const { realm, nonce } = Object.fromEntries(Array.from(header.matchAll(/(realm|nonce)="([^"]+)"/g),
    ([, name, value]) => [name, value]));
  const md5 = (value) => createHash('md5').update(value).digest('hex');
  const digest = md5(`${md5(`synthetic:${realm}:synthetic-password`)}:${nonce}:00000001:fixture:auth:${md5(`GET:${path}`)}`);
  const authorization = `Digest username="synthetic", realm="${realm}", nonce="${nonce}", uri="${path}", qop=auth, nc=00000001, cnonce="fixture", response="${digest}"`;
  const note = await fetch(url + path, { headers: { Authorization: authorization } });
  assert.equal(note.status, 200);
  assert.equal(await note.text(), 'synthetic note');
  const admin = await fetch(url + '/api/admin/public-share');
  assert.equal(admin.status, 403);
  await admin.text();
  const disabled = await action('disable');
  assert.deepEqual(await disabled.json(), { enabled: false, running: false, url: '' });
  let status;
  for (let attempt = 0; attempt < 20; attempt++) {
    const response = await fetch(url + path);
    status = response.status;
    await response.text();
    if (status === 503) break;
    await delay(20);
  }
  assert.equal(status, 503);
  assert.equal(await enable(), url);

  relay.closeTunnel();
  relay.closeAllConnections();
  await new Promise((resolve) => relay.close(resolve));
  relay = createManagedPublicRelay({ publicOrigin, tls });
  await listen(relay, port);
  let recovered;
  for (let attempt = 0; attempt < 40; attempt++) {
    const response = await fetch(endpoint);
    const current = await response.json();
    if (current.running && current.url !== url) {
      recovered = current.url;
      break;
    }
    await delay(75);
  }
  assert.ok(recovered, 'sharing should obtain a new address after relay restart');
  assert.match(new URL(recovered).hostname, /^[a-f0-9]{32}\.vitreus\.test$/);
  const oldAddress = await fetch(url + path);
  assert.equal(oldAddress.status, 404);
  await oldAddress.text();
  const newAddress = await fetch(recovered + path);
  assert.equal(newAddress.status, 401);
  assert.match(newAddress.headers.get('www-authenticate'), /^Digest /);
  await newAddress.text();
});

test('in-app quick tunnel publishes the ingress without any relay and restarts after it exits', { timeout: 20_000 }, async (t) => {
  const { setCredentials } = await import('../digest-auth.js');
  const dataRoot = mkdtempSync(join(tmpdir(), 'vitreus-local-tunnel-'));
  // A cleared private relay file must not block the in-app tunnel.
  writeFileSync(join(dataRoot, 'public-relay.json'), '{}');
  const runs = [];
  let current;
  const binding = {
    start(args) {
      if (current) return 1;
      const list = args.split('\x1f');
      const option = (name) => list[list.indexOf(name) + 1];
      const [host, port] = option('--metrics').split(':');
      const run = { origin: option('--url'), protocol: option('--protocol'), hostname: `device-${runs.length + 1}.trycloudflare.com` };
      run.metrics = createServer((request, response) => {
        if (request.url === '/ready') return response.end('{}');
        if (request.url === '/quicktunnel') return response.end(JSON.stringify({ hostname: run.hostname }));
        response.statusCode = 404;
        response.end();
      }).listen(Number(port), host);
      runs.push(run);
      current = run;
      return 0;
    },
    stop() {
      current?.metrics.close();
      current = undefined;
    },
    running: () => (current ? 1 : 0),
  };
  t.mock.method(process, '_linkedBinding', (name) => {
    if (name !== 'vitreus_tunnel') throw new Error('No such binding');
    return binding;
  });
  const app = express();
  app.use(express.json());
  app.get('/api/fs/readFile', (_, response) => response.send('synthetic note'));
  const local = createServer(app);
  const wss = new WebSocketServer({ noServer: true });
  const share = setupPublicShare(app, wss, local, () => true, dataRoot);
  t.after(async () => {
    share.stop();
    wss.close();
    setCredentials(null, null);
    rmSync(dataRoot, { recursive: true });
    local.closeAllConnections();
    await new Promise((resolve) => local.close(resolve));
  });
  setCredentials('synthetic', 'synthetic-password');
  const localPort = await listen(local);
  const endpoint = `http://127.0.0.1:${localPort}/api/admin/public-share`;
  const action = (value) => fetch(endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: value }),
  });
  // Plays the part of cloudflared: forwards visitors to the --url origin.
  const visit = (path, headers) => fetch(runs.at(-1).origin + path, { headers });

  const enabled = await action('enable');
  assert.equal(enabled.status, 200);
  assert.deepEqual(await enabled.json(), { enabled: true, running: true, url: 'https://device-1.trycloudflare.com' });
  // QUIC first, HTTP/2 only where UDP is blocked: forced HTTP/2 crawled at ~30 KB/s and dropped under load.
  assert.equal(runs[0].protocol, 'auto');
  const path = '/api/fs/readFile?vault=synthetic&path=note.md';
  const challenge = await visit(path);
  assert.equal(challenge.status, 401);
  await challenge.text();
  const { realm, nonce } = Object.fromEntries(Array.from(challenge.headers.get('www-authenticate').matchAll(/(realm|nonce)="([^"]+)"/g),
    ([, name, value]) => [name, value]));
  const md5 = (value) => createHash('md5').update(value).digest('hex');
  const digest = md5(`${md5(`synthetic:${realm}:synthetic-password`)}:${nonce}:00000001:fixture:auth:${md5(`GET:${path}`)}`);
  const authorization = `Digest username="synthetic", realm="${realm}", nonce="${nonce}", uri="${path}", qop=auth, nc=00000001, cnonce="fixture", response="${digest}"`;
  const note = await visit(path, { Authorization: authorization });
  assert.equal(await note.text(), 'synthetic note');
  const admin = await visit('/api/admin/public-share');
  assert.equal(admin.status, 403);
  await admin.text();
  const foreign = await visit(path, { Authorization: authorization, Origin: 'https://evil.example' });
  assert.equal(foreign.status, 403);
  await foreign.text();

  binding.stop();
  let recovered;
  for (let attempt = 0; attempt < 120; attempt++) {
    const state = await (await fetch(endpoint)).json();
    if (state.running && state.url !== 'https://device-1.trycloudflare.com') {
      recovered = state.url;
      break;
    }
    await delay(100);
  }
  assert.equal(recovered, 'https://device-2.trycloudflare.com');

  assert.deepEqual(await (await action('disable')).json(), { enabled: false, running: false, url: '' });
  assert.equal(binding.running(), 0);
});

// cloudflared returns from main() when trycloudflare.com refuses a new tunnel (429).
async function enableWithRefusals(t, refusals) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'vitreus-local-tunnel-'));
  let starts = 0;
  let current;
  const binding = {
    start(args) {
      if (current) return 1;
      starts++;
      if (starts <= refusals) return 0; // exited before registering
      const list = args.split('\x1f');
      const [host, port] = list[list.indexOf('--metrics') + 1].split(':');
      const hostname = `device-${starts}.trycloudflare.com`;
      current = createServer((request, response) => {
        if (request.url === '/ready') return response.end('{}');
        if (request.url === '/quicktunnel') return response.end(JSON.stringify({ hostname }));
        response.statusCode = 404;
        response.end();
      }).listen(Number(port), host);
      return 0;
    },
    stop() {
      current?.close();
      current = undefined;
    },
    running: () => (current ? 1 : 0),
  };
  t.mock.method(process, '_linkedBinding', () => binding);
  const app = express();
  app.use(express.json());
  const local = createServer(app);
  const wss = new WebSocketServer({ noServer: true });
  const share = setupPublicShare(app, wss, local, () => true, dataRoot);
  t.after(async () => {
    share.stop();
    wss.close();
    rmSync(dataRoot, { recursive: true });
    await new Promise((resolve) => local.close(resolve));
  });
  const response = await fetch(`http://127.0.0.1:${await listen(local)}/api/admin/public-share`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'enable' }),
  });
  return { status: response.status, body: await response.json(), starts: () => starts };
}

test('in-app quick tunnel asks again when trycloudflare refuses a new tunnel', { timeout: 20_000 }, async (t) => {
  const { status, body, starts } = await enableWithRefusals(t, 2);
  assert.equal(status, 200);
  assert.deepEqual(body, { enabled: true, running: true, url: 'https://device-3.trycloudflare.com' });
  assert.equal(starts(), 3);
});

test('in-app quick tunnel reports a refusal after three attempts', { timeout: 20_000 }, async (t) => {
  const { status, body, starts } = await enableWithRefusals(t, 3);
  assert.equal(status, 502);
  assert.deepEqual(body, { enabled: false, running: false, url: '', error: 'relay-unavailable' });
  assert.equal(starts(), 3);
});

test('provisioned registration over verified TLS and strict configured origins', { timeout: 8000 }, async (t) => {
  const env = await fixture(t, { tls });
  const unavailable = await env.request('/').response;
  assert.equal(unavailable.statusCode, 503);
  assert.equal(unavailable.headers['cache-control'], 'private, no-store');
  await assert.rejects(env.connect({ credential: randomBytes(32).toString('base64url') }), /401/);
  await assert.rejects(env.connect({ ca: undefined }), /self.signed/i);
  await assert.rejects(env.connect({ relayUrl: env.publicOrigin.replace('https:', 'ws:') }), /bare tunnel origin/);
  await assert.rejects(env.connect({ localOrigin: 'http://192.0.2.5:8912' }), /loopback ingress/);
  await assert.rejects(env.connect({ localOrigin: 'http://127.0.0.1:8912/other' }), /bare tunnel origin/);
  const pendingAbort = new AbortController();
  const pending = env.connect({ signal: pendingAbort.signal });
  pendingAbort.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await assert.rejects(env.connect({ signal: pendingAbort.signal }), { name: 'AbortError' });
  const activeAbort = new AbortController();
  const connector = await env.connect({ signal: activeAbort.signal });
  await assert.rejects(env.connect(), /409/);
  const wrongHost = await env.request('/', {
    servername: 'vitreus.test', headers: { Host: 'elsewhere.test' },
  }).response;
  assert.equal(wrongHost.statusCode, 421);
  const reserved = await env.request(tunnelPath).response;
  assert.equal(reserved.statusCode, 404);
  activeAbort.abort();
  await connector.closed;
  connector.close();
  connector.close();
});

test('HTTP preserves visitor Digest, sanitizes both hops, and streams upload and response', { timeout: 20_000 }, async (t) => {
  const env = await fixture(t, { tls });
  const observed = [];
  let produced = 0;
  const chunk = Buffer.alloc(64 * 1024, 65);
  const count = 512;
  env.local.on('request', (incoming, outgoing) => {
    observed.push({ url: incoming.url, headers: incoming.headers });
    if (incoming.headers.authorization !== digest) {
      outgoing.writeHead(401, { 'WWW-Authenticate': challenge });
      outgoing.end();
      return;
    }
    outgoing.writeHead(200, {
      'Cache-Control': 'public, max-age=3600', Connection: 'X-Origin-Hop',
      'X-Origin-Hop': 'discard', 'X-Vitreus-Tunnel-Ticket': 'discard',
      'Set-Cookie': ['a=1; Secure', 'b=2; Secure'],
    });
    incoming.pipe(outgoing);
    incoming.on('data', (buffer) => { produced += buffer.length; });
  });
  await env.connect();
  const url = '/echo?name=a%2Fb';
  const unauthorized = await env.request(url).response;
  assert.equal(unauthorized.statusCode, 401);
  assert.equal(unauthorized.headers['www-authenticate'], challenge);
  await readBody(unauthorized);

  const expected = createHash('sha256');
  for (let i = 0; i < count; i += 1) expected.update(chunk);
  const source = Readable.from((function* () {
    for (let i = 0; i < count; i += 1) yield chunk;
  })());
  const { response } = env.request(url, {
    method: 'POST',
    headers: {
      Authorization: digest, Connection: 'X-Visitor-Hop, TE', 'X-Visitor-Hop': 'discard',
      'X-Forwarded-Host': 'elsewhere.test', 'X-Vitreus-Tunnel-Ticket': 'discard',
      'X-Vitreus-Tunnel-Client-IP': '192.0.2.100',
      'Proxy-Authorization': 'Basic discard', TE: 'trailers',
    },
  }, source);
  const result = await response;
  assert.equal(result.statusCode, 200);
  assert.equal(result.headers['cache-control'], 'private, no-store');
  assert.deepEqual(result.headers['set-cookie'], ['a=1; Secure', 'b=2; Secure']);
  assert.equal(result.headers['x-origin-hop'], undefined);
  assert.equal(result.headers['x-vitreus-tunnel-ticket'], undefined);
  await delay(100);
  assert.ok(produced < count * chunk.length, 'paused visitor must backpressure the response and origin');
  assert.equal(await hashBody(result), expected.digest('hex'));
  assert.equal(produced, count * chunk.length);
  const { headers } = observed[1];
  assert.equal(observed[1].url, url);
  assert.equal(headers.authorization, digest);
  assert.equal(headers.host, env.publicHost);
  assert.equal(headers['x-vitreus-tunnel-client-ip'], '127.0.0.1');
  for (const key of ['x-visitor-hop', 'x-forwarded-host', 'x-vitreus-tunnel-ticket', 'proxy-authorization', 'te']) {
    assert.equal(headers[key], undefined);
  }
});

test('WebSocket upgrades relay origin 401 and forward protocol, messages, and close', { timeout: 8000 }, async (t) => {
  const env = await fixture(t, { tls });
  const localWs = new WebSocketServer({ noServer: true });
  t.after(() => {
    for (const socket of localWs.clients) socket.terminate();
    localWs.close();
  });
  env.local.on('upgrade', (incoming, socket, head) => {
    if (incoming.headers.authorization !== digest) {
      socket.end(`HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nWWW-Authenticate: ${challenge}\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    assert.equal(incoming.headers.host, env.publicHost);
    localWs.handleUpgrade(incoming, socket, head, (ws) => {
      ws.on('message', (message, binary) => ws.send(message, { binary }));
    });
  });
  await env.connect();
  const denied = env.openWebSocket('/echo?name=a%2Fb');
  const [, denial] = await once(denied, 'unexpected-response');
  assert.equal(denial.statusCode, 401);
  assert.equal(denial.headers['www-authenticate'], challenge);
  assert.equal(denial.headers['cache-control'], 'private, no-store');
  const deniedClosed = once(denied, 'close');
  denied.on('error', () => {});
  denied.terminate();
  await deniedClosed.catch(() => {});

  const visitor = env.openWebSocket('/echo?name=a%2Fb', {
    protocols: ['synthetic'], headers: { Authorization: digest },
  });
  const [[upgrade]] = await Promise.all([once(visitor, 'upgrade'), once(visitor, 'open')]);
  assert.equal(upgrade.headers['cache-control'], 'private, no-store');
  assert.equal(visitor.protocol, 'synthetic');
  for (const message of ['text fixture', Buffer.alloc(128 * 1024, 117)]) {
    const received = once(visitor, 'message');
    visitor.send(message);
    const [echo, binary] = await received;
    assert.equal(binary, Buffer.isBuffer(message));
    assert.deepEqual(echo, Buffer.from(message));
  }
  const closed = once(visitor, 'close');
  visitor.close(4000, 'fixture done');
  const [code, reason] = await closed;
  assert.equal(code, 4000);
  assert.equal(reason.toString(), 'fixture done');
});

test('HTTPS and WSS reach real public ingress with the visitor Digest challenge', { timeout: 8000 }, async (t) => {
  const { listenPublicIngress } = await import('../public-ingress.js');
  const { setCredentials } = await import('../digest-auth.js');
  const env = await fixture(t, { tls });
  const wss = new WebSocketServer({ noServer: true });
  wss.on('connection', (socket) => socket.send('synthetic websocket'));
  setCredentials('synthetic', 'synthetic-password');
  t.after(() => {
    setCredentials(null, null);
    for (const socket of wss.clients) socket.terminate();
    wss.close();
  });
  const ingress = await listenPublicIngress({
    publicOrigin: env.publicOrigin,
    app: (_incoming, outgoing) => outgoing.end('synthetic note'),
    wss,
  });
  t.after(() => ingress.close());
  await env.connect({ localOrigin: ingress.localOrigin });
  const path = '/api/fs/readFile?vault=synthetic&path=note%2Emd';
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  const first = env.request(path, { agent });
  const challenge = await first.response;
  assert.equal(challenge.statusCode, 401);
  await readBody(challenge);
  const { realm, nonce } = Object.fromEntries(Array.from(challenge.headers['www-authenticate']
    .matchAll(/(realm|nonce)="([^"]+)"/g), ([, name, value]) => [name, value]));
  const auth = (target, nc) => {
    const md5 = (value) => createHash('md5').update(value).digest('hex');
    const response = md5(`${md5(`synthetic:${realm}:synthetic-password`)}:${nonce}:${nc}:fixture:auth:${md5(`GET:${target}`)}`);
    return `Digest username="synthetic", realm="${realm}", nonce="${nonce}", uri="${target}", qop=auth, nc=${nc}, cnonce="fixture", response="${response}"`;
  };
  const retry = env.request(path, { agent, headers: { Authorization: auth(path, '00000001') } });
  const publicNote = await retry.response;
  assert.equal(retry.client.reusedSocket, true);
  assert.equal(publicNote.statusCode, 200);
  assert.equal(await readBody(publicNote), 'synthetic note');
  const [session] = publicNote.headers['set-cookie'];
  assert.match(session, /^__Host-vitreus-sync=.*; Secure; HttpOnly; SameSite=Strict$/);
  const cookie = session.split(';', 1)[0];
  const cookieOnly = await env.request(path, { headers: { Cookie: cookie } }).response;
  assert.equal(cookieOnly.statusCode, 401);
  await readBody(cookieOnly);
  const admin = await env.request('/api/admin/lan-share', {
    headers: { Authorization: auth('/api/admin/lan-share', '00000002') },
  }).response;
  assert.equal(admin.statusCode, 403);
  await readBody(admin);

  const ws = env.openWebSocket('/ws', {
    origin: env.publicOrigin, headers: { Cookie: cookie },
  });
  const [message] = await once(ws, 'message');
  assert.equal(message.toString(), 'synthetic websocket');
  const closed = once(ws, 'close');
  ws.close();
  await closed;
});

test('public ingress lets visitors revalidate vault files but never stores API responses', { timeout: 8000 }, async (t) => {
  const { listenPublicIngress } = await import('../public-ingress.js');
  const { setCredentials } = await import('../digest-auth.js');
  const vault = mkdtempSync(join(tmpdir(), 'vitreus-ingress-cache-'));
  writeFileSync(join(vault, 'photo.png'), randomBytes(2048));
  const app = express();
  app.use('/vault-files/synthetic', express.static(vault));
  app.get('/api/fs/stat', (_, response) => response.json({ size: 1 }));
  const wss = new WebSocketServer({ noServer: true });
  setCredentials('synthetic', 'synthetic-password');
  const ingress = await listenPublicIngress({ app, wss, publicOrigin: 'https://device.trycloudflare.com' });
  t.after(() => {
    ingress.close();
    wss.close();
    setCredentials(null, null);
    rmSync(vault, { recursive: true });
  });
  const md5 = (value) => createHash('md5').update(value).digest('hex');
  const challenge = await fetch(`${ingress.localOrigin}/api/fs/stat`);
  await challenge.text();
  const { realm, nonce } = Object.fromEntries(Array.from(challenge.headers.get('www-authenticate')
    .matchAll(/(realm|nonce)="([^"]+)"/g), ([, name, value]) => [name, value]));
  let nc = 0;
  const get = (path, headers = {}) => {
    const count = (++nc).toString(16).padStart(8, '0');
    const response = md5(`${md5(`synthetic:${realm}:synthetic-password`)}:${nonce}:${count}:fixture:auth:${md5(`GET:${path}`)}`);
    return fetch(ingress.localOrigin + path, { headers: { ...headers,
      Authorization: `Digest username="synthetic", realm="${realm}", nonce="${nonce}", uri="${path}", qop=auth, nc=${count}, cnonce="fixture", response="${response}"` } });
  };

  const photo = await get('/vault-files/synthetic/photo.png');
  assert.equal(photo.status, 200);
  assert.equal((await photo.arrayBuffer()).byteLength, 2048);
  assert.equal(photo.headers.get('cache-control'), 'private, no-cache');
  const etag = photo.headers.get('etag');
  assert.ok(etag);
  // As the browser revalidates its cached copy (fetch() would add no-cache to a manual conditional request).
  const again = await get('/vault-files/synthetic/photo.png', { 'If-None-Match': etag, 'Cache-Control': 'max-age=0' });
  assert.equal(again.status, 304);
  await again.arrayBuffer();

  const api = await get('/api/fs/stat');
  assert.equal(api.status, 200);
  await api.text();
  assert.equal(api.headers.get('cache-control'), 'private, no-store');
});

test('attachment timeout frees a slot and rejects the stale ticket', { timeout: 8000 }, async (t) => {
  const env = await fixture(t, { tls, relay: { maxStreams: 1, attachTimeoutMs: 75 } });
  const headers = { Authorization: `Bearer ${credential}` };
  const control = env.openWebSocket(tunnelPath, { headers });
  const [ready] = await once(control, 'message');
  assert.equal(ready.toString(), 'ready');
  const notification = once(control, 'message');
  const visitor = env.request('/first');
  const [ticket] = await notification;
  assert.match(ticket.toString(), /^[a-f0-9]{32}$/);
  const expired = await visitor.response;
  assert.equal(expired.statusCode, 504);
  await readBody(expired);

  const stale = env.openWebSocket(tunnelPath, {
    headers: { ...headers, 'X-Vitreus-Tunnel-Ticket': ticket.toString() },
  });
  const [error] = await once(stale, 'error');
  assert.match(error.message, /404/);
  const secondNotification = once(control, 'message');
  const next = env.request('/second');
  const [nextTicket] = await secondNotification;
  assert.notEqual(nextTicket.toString(), ticket.toString());
  const controlClosed = once(control, 'close');
  control.terminate();
  await controlClosed;
  assert.equal((await next.response).statusCode, 502);
});

test('visitor cancellation releases relay capacity and closes the loopback origin socket', { timeout: 8000 }, async (t) => {
  const env = await fixture(t, { tls, relay: { maxStreams: 1 } });
  let closed;
  env.local.on('request', (incoming, outgoing) => {
    if (incoming.url === '/held') {
      closed = once(outgoing, 'close');
      outgoing.write('waiting');
    } else {
      outgoing.end('released');
    }
  });
  await env.connect();
  const held = env.request('/held');
  const heldResponse = await held.response;
  assert.equal(heldResponse.statusCode, 200);
  const busy = await env.request('/').response;
  assert.equal(busy.statusCode, 503);
  await readBody(busy);
  held.client.destroy();
  await closed;
  const next = await env.request('/').response;
  assert.equal(await readBody(next), 'released');
});
