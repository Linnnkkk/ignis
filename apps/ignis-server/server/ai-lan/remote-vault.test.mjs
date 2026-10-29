import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'module';
import crypto from 'crypto';
const require = createRequire(import.meta.url);
const { createRemoteVaultTools } = require('./remote-vault');
const hash = text => crypto.createHash('sha256').update(text).digest('hex');
const entry = (name, directory = false) => ({ name, isDirectory: () => directory, isFile: () => !directory, isSymbolicLink: () => false });
function fixture() {
  let mounted;
  let allowed = true;
  let writable = true;
  let session = true;
  const files = new Map([['a.md', '# Hello\n- [ ] task #tag\n[[b]]'], ['dir/b.md', 'needle']]);
  const backend = {
    stat: vi.fn(async rel => ({ size: Buffer.byteLength(files.get(rel) || ''), mtimeMs: 123,
      isFile: () => files.has(rel), isDirectory: () => rel === '' || rel === 'dir' })),
    readdir: vi.fn(async rel => rel === '' ? [entry('a.md'), entry('dir', true), entry('.obsidian', true), entry('.secret.md'), entry('image.png')] : [entry('b.md')]),
    readFile: vi.fn(async rel => files.get(rel)),
    readVersioned: vi.fn(async rel => ({ content: files.get(rel), etag: '"v1"' })),
    conditionalWrite: vi.fn(async (rel, content) => files.set(rel, content)),
  };
  mounted = backend;
  const backups = { save: vi.fn(() => ({})), list: vi.fn(() => []), read: vi.fn(() => ({ content: 'restored' })) };
  const cache = { applyMutation: vi.fn(async () => {}) };
  const assertOpen = vi.fn();
  const tools = createRemoteVaultTools({ registry: { backendForVaultId: id => id === 'dav' ? mounted : null },
    access: { allows: (_id, write) => allowed && (!write || writable) }, assertOpen,
    assertSession: vi.fn((generation, token) => {
      expect([generation, token]).toEqual([7, 'token']);
      if (!session) throw Object.assign(new Error('revoked'), { code: 'UNAUTHORIZED' });
    }), backups, cache });
  return { ...tools, backend, backups, cache, files, assertOpen,
    call: (method, params = {}) => tools.dispatch(method, { vaultId: 'dav', ...params }, 'token', 7),
    unmount: () => { mounted = null; }, replace: () => { mounted = { ...backend }; },
    revoke: () => { allowed = false; }, readOnly: () => { writable = false; }, logout: () => { session = false; } };
}
describe('remote AI vault tools', () => {
  it.each([['ENOENT','NOT_FOUND'],['EACCES','FORBIDDEN'],['ENOTSUP','UNSUPPORTED'],['EBUSY','UNAVAILABLE'],['ENOSPC','UNAVAILABLE'],['EPRECONDITION','CONFLICT']])('normalizes remote %s errors to %s', async (code, expected) => {
    const f = fixture();
    f.backend.stat.mockRejectedValue(Object.assign(new Error('upstream'), { code }));
    await expect(f.call('read', { path: 'a.md' })).rejects.toMatchObject({ code: expected });
  });
  it('normalizes the actual WebDAV timeout error shape to unavailable', async () => {
    const { WebdavError } = require('../webdav/client');
    const f = fixture();
    f.backend.stat.mockRejectedValue(new WebdavError('WebDAV request timed out'));
    await expect(f.call('read', { path: 'a.md' })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });
  it('lists real remote Markdown and reads content/revision without touching placeholders', async () => {
    const f = fixture();
    expect(await f.call('list')).toEqual([{ name: 'a.md', type: 'file' }, { name: 'dir', type: 'directory' }]);
    expect(await f.call('read', { path: 'dir/b.md' })).toEqual({ path: 'dir/b.md', content: 'needle', revision: hash('needle') });
    expect(await f.call('search', { query: 'NEEDLE' })).toEqual([{ path: 'dir/b.md', excerpt: 'needle' }]);
    expect(f.backend.readdir).toHaveBeenCalledWith('dir');
    expect(f.backend.readdir).not.toHaveBeenCalledWith('.obsidian');
  });
  it('marks an acknowledged write when the mount disappears during PUT', async () => {
    const f = fixture();
    f.backend.conditionalWrite.mockImplementation(async (rel, content) => { f.files.set(rel, content); f.unmount(); });
    await expect(f.call('create', { path: 'new.md', content: 'saved' })).rejects.toMatchObject({ code: 'UNAVAILABLE', committed: true });
    expect(f.files.get('new.md')).toBe('saved');
  });
  it('supports read-only backends without versioned reads', async () => {
    const f = fixture();
    delete f.backend.readVersioned;
    expect((await f.call('read', { path: 'a.md' })).content).toContain('Hello');
    await expect(f.call('edit', { path: 'a.md', content: 'x', expectedRevision: hash(f.files.get('a.md')) })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(f.backend.conditionalWrite).not.toHaveBeenCalled();
  });
  it.each(['../a.md', '.obsidian/a.md', 'dir/.private.md', 'image.png', '/a.md', 'C:a.md', 'dir\\a.md'])('rejects forbidden file path %s', async path => {
    const f = fixture();
    await expect(f.call('read', { path })).rejects.toHaveProperty('code');
    expect(f.backend.stat).not.toHaveBeenCalled();
  });
  it('reuses existing query semantics for metadata/tasks/query/tags/outline/read_lines/links/backlinks', async () => {
    const f = fixture();
    expect((await f.call('metadata', { path: 'a.md' })).tags).toContain('tag');
    expect((await f.call('tasks')).items).toHaveLength(1);
    expect((await f.call('query', { query: 'needle' })).items[0].path).toBe('dir/b.md');
    expect((await f.call('tags')).items).toEqual([{ tag: 'tag', count: 1 }]);
    expect((await f.call('outline', { path: 'a.md' })).headings[0].title).toBe('Hello');
    expect((await f.call('read_lines', { path: 'a.md', startLine: 1, lineCount: 1 })).content).toBe('# Hello');
    expect((await f.call('links', { path: 'a.md' })).links).toHaveLength(1);
    expect((await f.call('backlinks', { path: 'dir/b.md' })).items).toHaveLength(1);
  });
  it.each(['unmount', 'replace', 'revoke', 'logout'])('fails closed if %s occurs during remote read', async action => {
    const f = fixture();
    f.backend.readVersioned.mockImplementation(async () => { f[action](); return { content: 'secret', etag: '"v1"' }; });
    await expect(f.call('read', { path: 'a.md' })).rejects.toHaveProperty('code', action === 'logout' ? 'UNAUTHORIZED' : action === 'revoke' ? 'FORBIDDEN' : 'UNAVAILABLE');
  });
  it('rechecks after failing awaits too', async () => {
    const f = fixture();
    f.backend.stat.mockImplementation(async () => { f.unmount(); throw new Error('transport'); });
    await expect(f.call('read', { path: 'a.md' })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });
  it('checks directory, file, byte, entry and depth bounds', async () => {
    const f = fixture();
    f.backend.readdir.mockResolvedValueOnce(Array.from({ length: 501 }, () => entry('x.md')));
    await expect(f.call('list')).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' });
    f.backend.stat.mockResolvedValueOnce({ size: 1024 * 1024 + 1, isFile: () => true });
    await expect(f.call('read', { path: 'a.md' })).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' });
    f.backend.readVersioned.mockResolvedValueOnce({ content: 'x'.repeat(1024 * 1024 + 1) });
    await expect(f.call('read', { path: 'a.md' })).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' });
    f.backend.readdir.mockResolvedValue(Array.from({ length: 10001 }, () => entry('.hidden')));
    await expect(f.call('search', { query: 'x' })).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' });
    f.backend.readdir.mockResolvedValue([entry('deep', true)]);
    await expect(f.call('search', { query: 'x' })).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' });
  });
  it('enforces the total scan file and byte budgets', async () => {
    const f = fixture();
    f.backend.readdir.mockResolvedValue(Array.from({ length: 501 }, (_, i) => entry(`${i}.md`)));
    f.backend.stat.mockResolvedValue({ size: 1, isFile: () => true });
    f.backend.readVersioned.mockResolvedValue({ content: 'x' });
    await expect(f.call('query')).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' });
    expect(f.backend.readVersioned).toHaveBeenCalledTimes(500);
    f.backend.readdir.mockResolvedValue(Array.from({ length: 9 }, (_, i) => entry(`${i}.md`)));
    f.backend.readVersioned.mockResolvedValue({ content: 'x'.repeat(1024 * 1024) });
    await expect(f.call('query')).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' });
  });
  it.each(['stat', 'readdir'])('rechecks mount after %s resolves', async method => {
    const f = fixture();
    const original = f.backend[method].getMockImplementation();
    f.backend[method].mockImplementation(async (...args) => {
      const result = await original(...args);
      f.unmount();
      return result;
    });
    await expect(f.call('list')).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });
  it('rechecks mount after backup listing and prevents unguarded writes on legacy backends', async () => {
    const f = fixture();
    delete f.backend.conditionalWrite;
    await expect(f.call('create', { path: 'new.md', content: 'x' })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    f.backups.list.mockImplementation(async () => { f.unmount(); return []; });
    await expect(f.call('backups', { path: 'a.md' })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });
  it('stops search at 100 matches', async () => {
    const f = fixture();
    f.backend.readdir.mockResolvedValue(Array.from({ length: 101 }, (_, i) => entry(`${i}.md`)));
    f.backend.stat.mockResolvedValue({ size: 6, isFile: () => true });
    f.backend.readVersioned.mockResolvedValue({ content: 'needle' });
    expect(await f.call('search', { query: 'needle' })).toHaveLength(100);
    expect(f.backend.readVersioned).toHaveBeenCalledTimes(100);
  });
  it.each([null, 'W/"weak"', 'unquoted', '"bad\r\ntag"'])('refuses write without strong ETag %s', async etag => {
    const f = fixture();
    f.backend.readVersioned.mockResolvedValue({ content: 'old', etag });
    await expect(f.call('edit', { path: 'a.md', content: 'new', expectedRevision: hash('old') })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(f.backups.save).not.toHaveBeenCalled();
    expect(f.backend.conditionalWrite).not.toHaveBeenCalled();
  });
  it.each(['edit', 'append', 'patch', 'restore'])('backs up and conditionally commits %s', async method => {
    const f = fixture();
    const old = f.files.get('a.md');
    const params = { path: 'a.md', expectedRevision: hash(old), content: 'new', oldText: 'Hello', newText: 'Updated', backupId: 'id' };
    const expected = method === 'append' ? old + 'new' : method === 'patch' ? old.replace('Hello', 'Updated') : method === 'restore' ? 'restored' : 'new';
    expect(await f.call(method, params)).toEqual({ path: 'a.md', revision: hash(expected) });
    expect(f.backups.save).toHaveBeenCalledWith({ vaultId: 'dav', path: 'a.md', content: old, revision: hash(old) });
    expect(f.backend.conditionalWrite).toHaveBeenCalledWith('a.md', expected, { etag: '"v1"', create: false });
    expect(f.backups.save.mock.invocationCallOrder[0]).toBeLessThan(f.backend.conditionalWrite.mock.invocationCallOrder[0]);
  });
  it('creates with no-overwrite precondition and reports remote conflicts', async () => {
    const f = fixture();
    await f.call('create', { path: 'new.md', content: 'new' });
    expect(f.backend.conditionalWrite).toHaveBeenCalledWith('new.md', 'new', { etag: undefined, create: true });
    f.backend.conditionalWrite.mockRejectedValueOnce(Object.assign(new Error('412'), { code: 'EPRECONDITION' }));
    await expect(f.call('create', { path: 'new.md', content: 'new' })).rejects.toMatchObject({ code: 'CONFLICT' });
  });
  it('requires revision, rejects mismatch and ambiguous patches before backups or writes', async () => {
    const f = fixture();
    await expect(f.call('edit', { path: 'a.md', content: 'new' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(f.call('edit', { path: 'a.md', content: 'new', expectedRevision: hash('wrong') })).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(f.call('patch', { path: 'a.md', oldText: 'missing', newText: 'x', expectedRevision: hash(f.files.get('a.md')) })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(f.backups.save).not.toHaveBeenCalled();
    expect(f.backend.conditionalWrite).not.toHaveBeenCalled();
  });
  it('does not write after backup failure or permission/session/mount changes at backup await', async () => {
    for (const action of ['unmount', 'replace', 'revoke', 'logout', 'readOnly']) {
      const f = fixture();
      f.backups.save.mockImplementation(async () => { f[action](); });
      await expect(f.call('edit', { path: 'a.md', content: 'new', expectedRevision: hash(f.files.get('a.md')) })).rejects.toHaveProperty('code');
      expect(f.backend.conditionalWrite).not.toHaveBeenCalled();
    }
    const f = fixture();
    f.backups.save.mockRejectedValue(new Error('backup failed'));
    await expect(f.call('edit', { path: 'a.md', content: 'new', expectedRevision: hash(f.files.get('a.md')) })).rejects.toThrow('backup failed');
    expect(f.backend.conditionalWrite).not.toHaveBeenCalled();
  });
  it('returns cache warning after committed write, but never swallows authorization changes', async () => {
    const f = fixture();
    f.cache.applyMutation.mockRejectedValueOnce(new Error('cache failed'));
    expect(await f.call('create', { path: 'new.md', content: '' })).toMatchObject({ committed: true, warning: 'CACHE_REFRESH_FAILED' });
    f.cache.applyMutation.mockImplementation(async () => { f.logout(); });
    await expect(f.call('create', { path: 'new2.md', content: '' })).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });
  it.each(['unmount', 'replace', 'revoke', 'logout', 'readOnly'])('preserves committed acknowledgement when %s occurs during cache refresh', async action => {
    const f = fixture();
    f.cache.applyMutation.mockImplementation(async () => { f[action](); });
    const code = action === 'logout' ? 'UNAUTHORIZED' : action === 'revoke' || action === 'readOnly' ? 'FORBIDDEN' : 'UNAVAILABLE';
    await expect(f.call('create', { path: 'committed.md', content: 'saved' })).rejects.toMatchObject({ code, committed: true });
    expect(f.files.get('committed.md')).toBe('saved');
    expect(f.backend.conditionalWrite).toHaveBeenCalledTimes(1);
  });
  it('lists bound backups and rejects inspect explicitly', async () => {
    const f = fixture();
    expect(await f.call('backups', { path: 'a.md' })).toEqual([]);
    expect(f.backups.list).toHaveBeenCalledWith({ vaultId: 'dav', path: 'a.md' });
    await expect(f.call('inspect', { path: 'a.md' })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  });
});
