import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { runBackgroundRead } = require('./background-reads');

function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }

describe('bounded background reads', () => {
  it('admits only four speculative reads and refills as individual files finish', async () => {
    const backend = {};
    const held = Array.from({length: 50}, deferred);
    let active = 0, peak = 0, started = 0;
    const tasks = held.map(d => runBackgroundRead(backend, async () => {
      active++; started++; peak = Math.max(peak, active);
      await d.promise; active--; return 'ok';
    }));
    await Promise.resolve();
    expect(started).toBe(4);
    // A slow first file cannot prevent completed siblings from releasing slots.
    for (let i = 1; i < 50; i++) held[i].resolve();
    await Promise.all(tasks.slice(1));
    expect(started).toBe(50);
    expect(active).toBe(1);
    expect(peak).toBe(4);
    held[0].resolve();
    await Promise.all(tasks);
  });
  it('releases slots after failures and synchronous throws', async () => {
    const backend = {};
    const results = await Promise.allSettled(Array.from({length: 12}, (_, i) =>
      runBackgroundRead(backend, () => { if (i < 8) throw Error('fixture'); return i; })));
    expect(results.filter(r => r.status === 'rejected')).toHaveLength(8);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(4);
  });
});
