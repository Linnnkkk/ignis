#!/usr/bin/env node
'use strict';
// Synthetic only. No registry, settings, vault, credentials, or application boot.
// Run: node tools/webdav-performance-145.cjs [--delay=40 --slow=200 --dirs=12 --repeats=3]
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const { createHash } = require('node:crypto');
const root = path.resolve(__dirname, '..');
const davDir = path.join(root, 'apps/ignis-server/server/webdav');
const options = { delay: 40, slow: 200, dirs: 12, repeats: 3 };
for (const arg of process.argv.slice(2)) {
  const match = /^--(delay|slow|dirs|repeats)=(\d+)$/.exec(arg);
  if (!match) throw new Error(`Unsupported argument: ${arg}`);
  options[match[1]] = Number(match[2]);
}
assert(options.delay > 0 && options.slow >= options.delay && options.dirs > 0 && options.repeats > 0);
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const baselineCommit = git('rev-parse', 'HEAD');
// Keep baseline relative dependency resolution intact: backend requires ./client.
// Only these two modules, both using Node builtins, are needed. No copied settings.
// Temporary modules deliberately retained: this task authorizes no deletion.
const temporaryModules = fs.mkdtempSync(path.join(os.tmpdir(), 'ignis-dav-perf-145-'));
const sources = {};
for (const name of ['client.js', 'backend.js']) {
  const source = execFileSync('git', ['show', `${baselineCommit}:apps/ignis-server/server/webdav/${name}`], { cwd: root });
  fs.writeFileSync(path.join(temporaryModules, name), source);
  sources[name] = { baseline: createHash('sha256').update(source).digest('hex'),
    current: createHash('sha256').update(fs.readFileSync(path.join(davDir, name))).digest('hex') };
}
const versions = {
  baseline: { ...require(path.join(temporaryModules, 'backend.js')), client: require(path.join(temporaryModules, 'client.js')) },
  current: { ...require(path.join(davDir, 'backend.js')), client: require(path.join(davDir, 'client.js')) },
};
const { runBackgroundRead } = require(path.join(davDir, 'background-reads.js'));
const quantile = (values, p) => [...values].sort((a, b) => a - b)[Math.max(0, Math.ceil(values.length * p) - 1)];
const round = n => Number(n.toFixed(2));
function fakeDav() {
  let active = 0, maximum = 0;
  const calls = [], waiters = [];
  function notify() {
    for (const waiter of [...waiters]) if (calls.length >= waiter.n) {
      waiters.splice(waiters.indexOf(waiter), 1); waiter.resolve();
    }
  }
  const entry = (rel, dir) => `<d:response><d:href>/dav/${rel}${dir && rel ? '/' : ''}</d:href><d:propstat><d:prop><d:resourcetype>${dir ? '<d:collection/>' : ''}</d:resourcetype><d:getcontentlength>16</d:getcontentlength><d:getlastmodified>Tue, 14 Nov 2023 22:13:20 GMT</d:getlastmodified></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
  const server = http.createServer((req, res) => {
    assert(!req.headers.authorization, 'Synthetic endpoint must receive no credentials');
    const rel = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname).replace(/^\/dav\/?/, '').replace(/\/$/, '');
    const call = { method: req.method, depth: req.headers.depth, rel, at: performance.now() };
    calls.push(call); active++; maximum = Math.max(maximum, active); notify();
    res.on('finish', () => { active--; call.serviceMs = performance.now() - call.at; });
    const delay = req.method === 'GET' && rel === 'bg-0.md' ? options.slow : options.delay;
    setTimeout(() => {
      if (req.method === 'GET') { res.writeHead(200).end('synthetic body\n'); return; }
      assert.equal(req.method, 'PROPFIND');
      if (req.headers.depth === 'infinity') { res.writeHead(403).end('Infinity deliberately unsupported'); return; }
      let xml = entry(rel, true);
      if (rel === '') for (let i = 0; i < options.dirs; i++) xml += entry(`dir-${i}`, true);
      else xml += entry(`${rel}/note.md`, false);
      res.writeHead(207, { 'Content-Type': 'application/xml' }).end(`<d:multistatus xmlns:d="DAV:">${xml}</d:multistatus>`);
    }, delay);
  });
  return {
    calls, server,
    waitStarted: n => calls.length >= n ? Promise.resolve() : new Promise(resolve => waiters.push({ n, resolve })),
    async start() { await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); return `http://127.0.0.1:${server.address().port}/dav/`; },
    async close() { const done = new Promise(resolve => server.close(resolve)); server.closeIdleConnections(); await done; },
    stats() { return { requests: calls.length, get: calls.filter(c => c.method === 'GET').length,
      infinity: calls.filter(c => c.depth === 'infinity').length, depth1: calls.filter(c => c.depth === '1').length,
      maxActualConcurrency: maximum, serviceP50Ms: round(quantile(calls.map(c => c.serviceMs), .5)),
      serviceP95Ms: round(quantile(calls.map(c => c.serviceMs), .95)) }; },
  };
}
async function measure(version, scenario) {
  const fixture = fakeDav();
  const url = await fixture.start();
  const backend = new versions[version].WebdavBackend(url);
  assert.equal(versions[version].client.agentFor('http:', false).maxSockets, 6);
  const latencies = [];
  const timed = async fn => { const start = performance.now(); const value = await fn(); latencies.push(performance.now() - start); return value; };
  const start = performance.now();
  let foregroundMs, foregroundServerQueueMs;
  try {
    if (scenario === 'same-path-32') {
      const values = await Promise.all(Array.from({ length: 32 }, () => timed(() => backend.readFile('same.md', 'utf8'))));
      assert(values.every(v => v === 'synthetic body\n'));
      assert.equal(fixture.calls.length, version === 'current' ? 1 : 32);
    } else if (scenario === 'background-50-foreground') {
      // Distinct paths eliminate dedup differences. Compare historical direct
      // submission vs the actual new runBackgroundRead scheduler (cap 4).
      const jobs = Array.from({ length: 50 }, (_, i) => timed(() => version === 'current'
        ? runBackgroundRead(backend, () => backend.readFile(`bg-${i}.md`))
        : backend.readFile(`bg-${i}.md`)));
      await fixture.waitStarted(version === 'current' ? 4 : 6);
      const demandedAt = performance.now();
      const foreground = backend.readFile('demanded.md');
      await foreground;
      foregroundMs = performance.now() - demandedAt;
      foregroundServerQueueMs = fixture.calls.find(c => c.rel === 'demanded.md').at - demandedAt;
      await Promise.all(jobs);
      assert.equal(fixture.calls.length, 51);
    } else if (scenario === 'tree-simultaneous-8') {
      // backend.listTree passes session:this in current source. HEAD has no
      // session sharing; no source is patched to simulate this experiment.
      const trees = await Promise.all(Array.from({ length: 8 }, () => timed(() => backend.listTree())));
      for (const result of trees) assert.equal(Object.keys(result.tree).length, options.dirs * 2);
      assert.equal(fixture.calls.length, (options.dirs + 2) * (version === 'current' ? 1 : 8));
    } else if (scenario === 'tree-sequential-3') {
      for (let i = 0; i < 3; i++) {
        const result = await timed(() => backend.listTree());
        assert.equal(Object.keys(result.tree).length, options.dirs * 2);
      }
      assert.equal(fixture.calls.length, 3 * (options.dirs + 1) + (version === 'current' ? 1 : 3));
    } else throw new Error(`Unknown scenario ${scenario}`);
    const elapsedMs = performance.now() - start;
    assert(fixture.stats().maxActualConcurrency <= 6);
    return { version, scenario, ...fixture.stats(), elapsedMs: round(elapsedMs),
      callerP50Ms: round(quantile(latencies, .5)), callerP95Ms: round(quantile(latencies, .95)),
      ...(foregroundMs === undefined ? {} : { foregroundMs: round(foregroundMs), foregroundServerQueueMs: round(foregroundServerQueueMs) }),
      completedOperationsPerSecond: round((scenario === 'same-path-32' ? 32 : scenario === 'background-50-foreground' ? 51 : scenario === 'tree-simultaneous-8' ? 8 : 3) * 1000 / elapsedMs),
      upstreamRequestsPerSecond: round(fixture.calls.length * 1000 / elapsedMs) };
  } finally { await fixture.close(); }
}
(async () => {
  const results = [];
  for (const scenario of ['same-path-32', 'background-50-foreground', 'tree-simultaneous-8', 'tree-sequential-3']) {
    for (let repeat = 0; repeat < options.repeats; repeat++) {
      // Alternate ordering to reduce systematic warmup/order effects.
      for (const version of repeat % 2 ? ['current', 'baseline'] : ['baseline', 'current']) {
        const row = { repeat: repeat + 1, ...await measure(version, scenario) };
        results.push(row); console.error(JSON.stringify(row));
      }
    }
  }
  const summaries = [];
  for (const scenario of [...new Set(results.map(r => r.scenario))]) for (const version of ['baseline', 'current']) {
    const rows = results.filter(r => r.scenario === scenario && r.version === version);
    const summary = { scenario, version, requests: rows.map(r => r.requests), maxActualConcurrency: Math.max(...rows.map(r => r.maxActualConcurrency)) };
    for (const key of ['elapsedMs', 'foregroundMs', 'foregroundServerQueueMs', 'completedOperationsPerSecond', 'upstreamRequestsPerSecond']) {
      if (rows[0][key] !== undefined) { summary[`${key}P50`] = round(quantile(rows.map(r => r[key]), .5)); summary[`${key}P95`] = round(quantile(rows.map(r => r[key]), .95)); }
    }
    summaries.push(summary);
  }
  console.log(JSON.stringify({ measuredAt: new Date().toISOString(), node: process.version, baselineCommit,
    temporaryModules, options, sources, summaries, results }, null, 2));
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
  for (const version of Object.values(versions)) version.client.agentFor('http:', false).destroy();
});
