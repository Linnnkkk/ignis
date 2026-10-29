// Async AI tools for mounted WebDAV vaults. Never touch their local placeholders.
const crypto = require('crypto');
const path = require('path');
const { createQueries } = require('./query');
const { parseNote } = require('./metadata');

// Keep these budgets identical to ai-lan/index.js.
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_LIST_ENTRIES = 500;
const MAX_SEARCH_FILES = 500;
const MAX_SEARCH_ENTRIES = 10000;
const MAX_SEARCH_BYTES = 8 * 1024 * 1024;
const MAX_SEARCH_MATCHES = 100;
const MAX_SEARCH_DEPTH = 32;
const fail = (code, message) => Object.assign(new Error(message), { code });
const revision = content => crypto.createHash('sha256').update(content).digest('hex');
const strongTag = etag => typeof etag === 'string' && /^"[\x21\x23-\x7e\x80-\xff]*"$/.test(etag);

function cleanPath(input, file = true) {
  if (typeof input !== 'string' || input.length > 1024 || input.includes('\0') ||
      input.includes('\\') || path.posix.isAbsolute(input) || /^[A-Za-z]:/.test(input)) {
    throw fail('BAD_REQUEST', 'Invalid path');
  }
  const parts = input.split('/').filter(part => part && part !== '.');
  if (parts.some(part => part === '..' || part.startsWith('.'))) throw fail('FORBIDDEN', 'Path is not allowed');
  if (file && (!parts.length || !parts.at(-1).endsWith('.md'))) throw fail('FORBIDDEN', 'Only Markdown files are allowed');
  return parts.join('/');
}

// dispatch(method, params, tokenHash, generation) matches the service RPC order.
// assertSession keeps the service's (generation, tokenHash) argument order.
// Callers must dispatch a remote/unmounted vault here, never retry via local fs.
function createRemoteVaultTools({ registry, access, assertSession, assertOpen, backups, cache }) {
  function context(params, tokenHash, generation, write = false) {
    const backend = registry.backendForVaultId(params.vaultId);
    function check() {
      assertOpen();
      assertSession(generation, tokenHash);
      if (!access.allows(params.vaultId, write)) throw fail('FORBIDDEN', 'Obsidian vault is not authorized or is read-only');
      if (!backend || registry.backendForVaultId(params.vaultId) !== backend) {
        throw fail('UNAVAILABLE', 'Remote vault is no longer mounted');
      }
    }
    check();
    return { backend, check, async wait(task) {
      check();
      try { return await task(); }
      catch (err) {
        const codes = { ENOENT: 'NOT_FOUND', EACCES: 'FORBIDDEN', ENOTSUP: 'UNSUPPORTED',
          ENOTEMPTY: 'CONFLICT', EPRECONDITION: 'CONFLICT', EBUSY: 'UNAVAILABLE',
          ENOSPC: 'UNAVAILABLE', EIO: 'UNAVAILABLE', ETIMEDOUT: 'UNAVAILABLE' };
        const code = codes[err.code] || (err.name === 'WebdavError' && err.status === 0 ? 'UNAVAILABLE' : undefined);
        if (code) throw fail(code, 'Remote vault operation failed: ' + code);
        throw err;
      } finally { check(); }
    } };
  }

  async function load(ctx, notePath, versioned = false) {
    const stat = await ctx.wait(() => ctx.backend.stat(notePath));
    if (!stat.isFile() || stat.isSymbolicLink?.()) throw fail('FORBIDDEN', 'Invalid Markdown file');
    if (stat.size > MAX_FILE_BYTES) throw fail('LIMIT_EXCEEDED', 'File is too large');
    let item;
    if (typeof ctx.backend.readVersioned === 'function') {
      item = await ctx.wait(() => ctx.backend.readVersioned(notePath, { maxBytes: MAX_FILE_BYTES }));
    } else {
      if (versioned) throw fail('UNSUPPORTED', 'WebDAV backend does not support safe conditional writes');
      const data = await ctx.wait(() => ctx.backend.readFile(notePath, 'utf8'));
      item = { content: Buffer.isBuffer(data) ? data.toString('utf8') : data, etag: null };
    }
    if (typeof item.content !== 'string') throw fail('BAD_REQUEST', 'Invalid Markdown content');
    if (Buffer.byteLength(item.content) > MAX_FILE_BYTES) throw fail('LIMIT_EXCEEDED', 'File is too large');
    return { path: notePath, content: item.content, revision: revision(item.content), etag: item.etag, modifiedAt: stat.mtimeMs };
  }

  function visible(entry) {
    if (typeof entry.name !== 'string' || !entry.name || entry.name.includes('/') || entry.name.includes('\\') || entry.name.includes('\0')) {
      throw fail('FORBIDDEN', 'Invalid remote directory entry');
    }
    return !entry.name.startsWith('.') && !entry.isSymbolicLink?.() &&
      (entry.isDirectory() || (entry.isFile() && entry.name.endsWith('.md')));
  }

  async function scan(ctx, onNote) {
    const notes = [];
    let entries = 0;
    let bytes = 0;
    async function walk(directory, depth) {
      const children = await ctx.wait(() => ctx.backend.readdir(directory));
      for (const entry of children) {
        ctx.check();
        if (++entries > MAX_SEARCH_ENTRIES) throw fail('LIMIT_EXCEEDED', 'Vault entry budget exceeded');
        if (!visible(entry)) continue;
        const relative = cleanPath(directory ? `${directory}/${entry.name}` : entry.name, false);
        if (entry.isDirectory()) {
          if (depth >= MAX_SEARCH_DEPTH) throw fail('LIMIT_EXCEEDED', 'Vault depth budget exceeded');
          if (await walk(relative, depth + 1)) { ctx.check(); return true; }
          ctx.check();
        } else {
          if (notes.length >= MAX_SEARCH_FILES) throw fail('LIMIT_EXCEEDED', 'Vault file budget exceeded');
          const { etag: _etag, ...note } = await load(ctx, relative);
          ctx.check();
          if ((bytes += Buffer.byteLength(note.content)) > MAX_SEARCH_BYTES) throw fail('LIMIT_EXCEEDED', 'Vault byte budget exceeded');
          notes.push(note);
          if (onNote?.(note)) return true;
        }
      }
      return false;
    }
    await walk('', 0);
    ctx.check();
    return notes.sort((a, b) => a.path.localeCompare(b.path));
  }

  async function read(params, tokenHash, generation) {
    const ctx = context(params, tokenHash, generation);
    const { etag: _etag, modifiedAt: _modifiedAt, ...note } = await load(ctx, cleanPath(params.path));
    ctx.check();
    return note;
  }

  async function scanNotes(params, tokenHash, generation) {
    const ctx = context(params, tokenHash, generation);
    const notes = await scan(ctx);
    ctx.check();
    return notes;
  }

  async function dispatch(method, params, tokenHash, generation) {
    if (!params || typeof params !== 'object' || Array.isArray(params)) throw fail('BAD_REQUEST', 'Expected an object');
    const writing = ['create', 'edit', 'append', 'patch', 'restore'].includes(method);
    const ctx = context(params, tokenHash, generation, writing);
    if (method === 'list') {
      const directory = cleanPath(params.path ?? '', false);
      const stat = await ctx.wait(() => ctx.backend.stat(directory));
      if (!stat.isDirectory() || stat.isSymbolicLink?.()) throw fail('BAD_REQUEST', 'Path is not a directory');
      const entries = await ctx.wait(() => ctx.backend.readdir(directory));
      if (entries.length > MAX_LIST_ENTRIES) throw fail('LIMIT_EXCEEDED', 'Directory has too many entries');
      return entries.filter(visible).map(entry => ({ name: entry.name, type: entry.isDirectory() ? 'directory' : 'file' }));
    }
    if (method === 'read') {
      const { etag: _etag, modifiedAt: _modifiedAt, ...note } = await load(ctx, cleanPath(params.path));
      ctx.check();
      return note;
    }
    if (method === 'search') {
      if (typeof params.query !== 'string' || !params.query || params.query.length > 256) throw fail('BAD_REQUEST', 'Invalid search query');
      const results = [];
      await scan(ctx, note => {
        const index = note.content.toLocaleLowerCase().indexOf(params.query.toLocaleLowerCase());
        if (index >= 0) results.push({ path: note.path, excerpt: note.content.slice(Math.max(0, index - 80), index + params.query.length + 160) });
        return results.length >= MAX_SEARCH_MATCHES;
      });
      ctx.check();
      return results;
    }
    if (['tasks', 'outline', 'read_lines', 'metadata', 'query', 'tags', 'links', 'backlinks'].includes(method)) {
      const single = ['outline', 'read_lines', 'metadata', 'links', 'backlinks'].includes(method);
      const note = single ? await load(ctx, cleanPath(params.path)) : null;
      ctx.check();
      const notes = ['tasks', 'query', 'tags', 'backlinks'].includes(method) ? await scan(ctx) : [];
      ctx.check();
      const queries = createQueries({ scan: () => notes, read: () => note, parseNote });
      return queries[method === 'read_lines' ? 'readLines' : method](params);
    }
    if (method === 'backups') return ctx.wait(() => backups.list({ vaultId: params.vaultId, path: cleanPath(params.path) }));
    if (method === 'inspect') throw fail('UNSUPPORTED', 'Remote file inspection is not supported; use Markdown read');
    if (!writing) throw fail('METHOD_NOT_FOUND', 'Unknown method');
    const notePath = cleanPath(params.path);
    if (typeof ctx.backend.conditionalWrite !== 'function') throw fail('UNSUPPORTED', 'WebDAV backend does not support safe conditional writes');
    let content;
    let etag;
    if (method === 'create') {
      content = params.content;
      if (typeof content !== 'string' || Buffer.byteLength(content) > MAX_FILE_BYTES) throw fail('BAD_REQUEST', 'Invalid content');
    } else {
      if (typeof params.expectedRevision !== 'string' || !/^[0-9a-f]{64}$/.test(params.expectedRevision)) throw fail('BAD_REQUEST', 'expectedRevision is required');
      const current = await load(ctx, notePath, true);
      ctx.check();
      if (current.revision !== params.expectedRevision) throw fail('CONFLICT', 'Revision does not match');
      if (!strongTag(current.etag)) throw fail('UNSUPPORTED', 'A strong WebDAV ETag is required for safe writes');
      etag = current.etag;
      content = params.content;
      if (method === 'append') {
        if (typeof params.content !== 'string') throw fail('BAD_REQUEST', 'Invalid content');
        content = current.content + params.content;
      }
      if (method === 'patch') {
        if (typeof params.oldText !== 'string' || !params.oldText || typeof params.newText !== 'string') throw fail('BAD_REQUEST', 'oldText and newText required');
        const first = current.content.indexOf(params.oldText);
        if (first < 0 || current.content.indexOf(params.oldText, first + 1) >= 0) throw fail('CONFLICT', 'oldText must match exactly once');
        content = current.content.slice(0, first) + params.newText + current.content.slice(first + params.oldText.length);
      }
      if (method === 'restore') content = (await ctx.wait(() => backups.read({ vaultId: params.vaultId, path: notePath, backupId: params.backupId }))).content;
      ctx.check();
      if (typeof content !== 'string') throw fail('BAD_REQUEST', 'Invalid content');
      if (Buffer.byteLength(content) > MAX_FILE_BYTES) throw fail('LIMIT_EXCEEDED', 'File is too large');
      await ctx.wait(() => backups.save({ vaultId: params.vaultId, path: notePath, content: current.content, revision: current.revision }));
      ctx.check();
    }
    let committed = false;
    try {
      await ctx.wait(async () => {
        await ctx.backend.conditionalWrite(notePath, content, { etag, create: method === 'create' });
        committed = true;
      });
      ctx.check();
      const result = { path: notePath, revision: revision(content) };
      if (cache) {
        try {
          await ctx.wait(() => cache.applyMutation(params.vaultId, { type: method === 'create' ? 'created' : 'modified', path: notePath }));
        } catch {
          ctx.check();
          return { ...result, committed: true, warning: 'CACHE_REFRESH_FAILED' };
        }
        ctx.check();
      }
      return result;
    } catch (err) {
      // A completed PUT remains acknowledged even if a later cache await detects
      // unmount/revocation. Never turn that result into a retryable write failure.
      if (committed) err.committed = true;
      throw err;
    }
  }
  return { dispatch, read, scanNotes };
}
module.exports = { createRemoteVaultTools };
