import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const source = fs.readFileSync(new URL('./file-actions.js', import.meta.url), 'utf8')
  .replace(/^import .*;$/m, '').replace(/export \{[^}]+\};/, 'globalThis.install = installFolderDrop;');
const file = (name, read = async () => new ArrayBuffer(3)) => ({ name, isFile: true,
  file: ok => ok({ size: 3, arrayBuffer: read }) });
const dir = (name, batches) => ({ name, isDirectory: true, createReader() {
  let i = 0; return { readEntries(ok) { ok(batches[i++] || []); } };
} });
function fixture(target = null) {
  const listeners = {}, writes = [], messages = [], existing = new Set();
  const context = { window: { __currentVaultId: 'A' }, Notice: class {}, console: { error() {} } };
  vm.createContext(context); vm.runInContext(source, context);
  const app = { dragManager: {}, vault: {
    getRoot: () => ({ path: '/' }),
    getAbstractFileByPath: p => p === 'destination' && target ? target : existing.has(p) ? {} : null,
    adapter: { exists: async p => existing.has(p) },
    createFolder: async p => { existing.add(p); writes.push(p); },
    createBinary: async p => { existing.add(p); writes.push(p); }
  } };
  const dispose = context.install(app, text => messages.push(text), {
    addEventListener: (name, fn) => { listeners[name] = fn; },
    removeEventListener: name => { delete listeners[name]; }
  });
  const event = entries => ({ target: { closest: q => q === '.nav-files-container' ? {} : target ? { getAttribute: () => 'destination' } : null },
    dataTransfer: { items: entries.map(entry => ({ kind: 'file', webkitGetAsEntry: () => entry })) },
    preventDefault() { this.prevented = true; }, stopImmediatePropagation() { this.stopped = true; } });
  return { context, app, listeners, writes, messages, existing, dispose, event };
}
test('imports all readEntries batches, nested and empty directories', async () => {
  const f = fixture();
  await f.listeners.drop(f.event([dir('资料', [[file('一.md')], [dir('空', []), dir('子', [[file('二.png')]])]])]));
  assert.deepEqual(f.writes, ['资料', '资料/一.md', '资料/空', '资料/子', '资料/子/二.png']);
});
test('skips conflicting roots and leaves ordinary files and internal moves to Obsidian', async () => {
  const f = fixture(); f.existing.add('资料');
  await f.listeners.drop(f.event([dir('资料', [[file('old.md')]])]));
  assert.equal(f.writes.length, 0); assert.match(f.messages.at(-1), /同名/);
  const single = f.event([file('one.md')]); await f.listeners.drop(single); assert.equal(single.stopped, undefined);
  f.app.dragManager.draggable = {}; const internal = f.event([dir('move', [])]);
  await f.listeners.drop(internal); assert.equal(internal.stopped, undefined);
});
test('targets hovered folder or the parent of a hovered file', async () => {
  for (const target of [{ path: 'dest', children: [] }, { path: 'dest/note.md', parent: { path: 'dest' } }]) {
    const f = fixture(target); await f.listeners.drop(f.event([dir('new', [[file('a.md')]])]));
    assert.deepEqual(f.writes, ['dest/new', 'dest/new/a.md']);
  }
});
test('invalid nested names abort preflight before any write', async () => {
  const f = fixture(); await f.listeners.drop(f.event([dir('new', [[file('../escape')]])]));
  assert.deepEqual(f.writes, []); assert.match(f.messages.at(-1), /中止/);
});
test('a vault switch or disposal during file reading stops the write', async () => {
  for (const action of ['switch', 'dispose']) {
    const f = fixture(); const data = file('note.md', async () => {
      if (action === 'switch') f.context.window.__currentVaultId = 'B'; else f.dispose();
      return new ArrayBuffer(3);
    });
    await f.listeners.drop(f.event([dir('new', [[data]])]));
    assert.deepEqual(f.writes, ['new']); assert.match(f.messages.at(-1), /已导入1项/);
  }
});
test('a target created by another writer is not overwritten', async () => {
  const f = fixture(); f.app.vault.adapter.exists = async () => true;
  await f.listeners.drop(f.event([dir('new', [[file('a.md')]])]));
  assert.deepEqual(f.writes, []); assert.match(f.messages.at(-1), /避免覆盖/);
});
