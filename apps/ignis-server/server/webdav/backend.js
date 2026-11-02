// WebDAV backend adapter: exposes a vault on a WebDAV server through the same
// call shapes routes/fs.js already uses against Node's fs. This lets a remote
// vault be mounted without rewriting every route — the routes keep calling
// stat/readFile/readdir/etc., only the provider underneath changes.
//
// Paths are vault-relative ("notes/a.md"); "" means the vault root. Node's fs
// takes absolute paths, so a later wiring step maps resolved paths back to
// relative ones before handing them here.
//
// Fidelity notes, all deliberate:
//  - appendFile is read-modify-write: WebDAV has no append primitive.
//  - utimes uses PROPPATCH on DAV:getlastmodified, which some servers ignore.
//  - mkdir is MKCOL: it cannot create parents, so callers needing recursive
//    behaviour must walk the path.
//  - Nothing here is a stream except openReadStream; large files must use it,
//    never readFile, or a multi-hundred-MB attachment lands in memory.

const { URL } = require("url");
const http = require("http");
const https = require("https");
const {
  WebdavError,
  listTree,
  request,
  agentFor,
  authHeader,
  parseDate,
  parseMultistatus,
  toRelPath,
  normalizeBasePath,
  PROPFIND_BODY,
} = require("./client");
const { WebdavMirror, strongEtag } = require("./mirror");

// A write queued before the first live crawl waits at most this long for it.
const RECONCILE_WAIT_MS = 30000;

const PROPSTAT_BODY =
  '<?xml version="1.0" encoding="utf-8"?>' +
  '<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/>' +
  "<d:getcontentlength/><d:getlastmodified/><d:creationdate/><d:getetag/></d:prop></d:propfind>";

const STATUS_TO_CODE = {
  401: "EACCES",
  403: "EACCES",
  404: "ENOENT",
  405: "ENOTSUP",
  409: "ENOTEMPTY",
  412: "EPRECONDITION",
  423: "EBUSY",
  507: "ENOSPC",
};

function mapError(status, what) {
  const code = STATUS_TO_CODE[status] || "EIO";
  const err = new Error(`WebDAV ${what} failed (HTTP ${status})`);

  err.code = code;
  err.status = status;

  return err;
}

function statsOf(isDir, size, mtime, ctime) {
  const mtimeMs = mtime || ctime || 0;
  const birthMs = ctime || mtimeMs;

  return {
    size: isDir ? 0 : size,
    mtimeMs,
    ctimeMs: birthMs,
    birthtimeMs: birthMs,
    atimeMs: mtimeMs,
    isFile: () => !isDir,
    isDirectory: () => isDir,
    isSymbolicLink: () => false,
    isBlockDevice: () => false,
    isCharacterDevice: () => false,
    isFIFO: () => false,
    isSocket: () => false,
    isFileSync() {
      return this.isFile();
    },
    isDirectorySync() {
      return this.isDirectory();
    },
    mtime: new Date(mtimeMs),
    ctime: new Date(birthMs),
    birthtime: new Date(birthMs),
    atime: new Date(mtimeMs),
  };
}

class WebdavBackend {
  constructor(vaultUrl, options = {}) {
    const url = new URL(vaultUrl);

    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new WebdavError("WebDAV URL must use http or https");
    }

    this.vaultUrl = vaultUrl;
    this.origin = url.protocol + "//" + url.host;
    this.basePath = normalizeBasePath(vaultUrl);
    this.username = options.username || "";
    this.password = options.password || "";
    this.insecure = Boolean(options.insecure);
    this.timeout = options.timeout || 20000;
    this._auth = authHeader(this.username, this.password);
    this._readFiles = new Map();
    this._adopted = new WeakSet();
    this.mirror = null;
    if (options.cacheDir) {
      try {
        this.mirror = new WebdavMirror(options.cacheDir);
      } catch (e) {
        console.warn("[webdav] local mirror disabled:", e.message);
      }
    }
    // Metadata loaded from disk may predate edits made on another device. Until
    // one live crawl has replaced it, writes wait so they can be checked
    // against what the other device saved.
    this._bootValidators = null;
    this.reconciled = !(this.mirror && this.mirror.hasSnapshot());
    if (!this.reconciled) {
      this._bootValidators = new Map();
      for (const rel of this.mirror.meta.keys()) {
        this._bootValidators.set(rel, this.mirror.validator(rel));
      }
    }
    this._reconcileWaiters = [];
  }

  // Resolves once a live crawl has replaced snapshot metadata (or after a cap,
  // so an unreachable server cannot hang writes forever; they then fail on
  // their own network request).
  whenReconciled() {
    if (this.reconciled) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const i = this._reconcileWaiters.indexOf(done);
        if (i >= 0) this._reconcileWaiters.splice(i, 1);
        resolve(false);
      }, RECONCILE_WAIT_MS);
      if (typeof timer.unref === "function") timer.unref();
      const done = () => { clearTimeout(timer); resolve(true); };
      this._reconcileWaiters.push(done);
    });
  }

  // True while bootstrap may still serve the persisted listing.
  canServeSnapshot() {
    return Boolean(this.mirror && this.mirror.hasSnapshot() && !this.reconciled);
  }

  snapshotListing() {
    return this.mirror.snapshotListing();
  }

  _adoptListing(listed) {
    if (!this.mirror || !listed || this._adopted.has(listed) || listed.stats?.truncated) return;
    this._adopted.add(listed);
    this.mirror.replaceFromListing(listed);
    if (!this.reconciled) {
      this.reconciled = true;
      for (const done of this._reconcileWaiters.splice(0)) done();
    }
  }

  // Mutations requested before reconciliation wait for it. A file that another
  // device changed since the snapshot is reported so the caller keeps both.
  async _gate(rel) {
    if (this.reconciled) return { conflict: false };
    await this.whenReconciled();
    if (!this._bootValidators || rel === undefined || !this.mirror) return { conflict: false };
    const before = this._bootValidators.get(rel);
    const now = this.mirror.validator(rel);
    return { conflict: Boolean(before && now && before !== now) };
  }

  _conflictPath(rel) {
    const slash = rel.lastIndexOf("/");
    const dir = slash >= 0 ? rel.slice(0, slash + 1) : "";
    const name = rel.slice(slash + 1);
    const dot = name.lastIndexOf(".");
    const base = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : "";
    const d = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    return `${dir}${base} (冲突副本 ${stamp})${ext}`;
  }

  // Records what the server now holds after a successful PUT, so the next
  // stat/read is served locally. Falls back to invalidation.
  async _recordWrite(rel, body, res) {
    if (!this.mirror) return;
    let etag = strongEtag(res && res.headers && res.headers.etag);
    let mtime = 0;
    try {
      const entries = await this.propfind(rel, 0);
      const target = entries.find((e) => toRelPath(e.href, this.basePath) === rel);
      if (target && !target.isDir && target.size === body.length) {
        etag = strongEtag(target.etag) || etag;
        mtime = target.mtime || 0;
      }
    } catch {
      // Unknown server state: never keep a stale entry.
    }
    if (!mtime && !etag) {
      this.mirror.deleteSubtree(rel);
      return;
    }
    this.mirror.setFile(rel, { size: body.length, mtime, ctime: mtime, etag });
    await this.mirror.writeBody(rel, body);
  }

  // Vault-relative path -> absolute URL. Each segment is percent-encoded so
  // Chinese note names and spaces survive the round trip.
  urlFor(rel) {
    const clean = String(rel || "").replace(/^\/+/, "").replace(/\/+$/, "");

    if (clean === "") {
      return this.origin + this.basePath;
    }

    const encoded = clean
      .split("/")
      .map((part) => encodeURIComponent(part))
      .join("/");

    return this.origin + this.basePath + encoded;
  }

  headers(extra = {}) {
    const out = { "User-Agent": "Vitreus-WebDAV/1.4.2" };

    if (this._auth) {
      out.Authorization = this._auth;
    }

    return Object.assign(out, extra);
  }

  async propfind(rel, depth) {
    const res = await request("PROPFIND", this.urlFor(rel), {
      headers: this.headers({
        Depth: String(depth),
        "Content-Type": "application/xml; charset=utf-8",
      }),
      body: rel === "" && depth === 1 ? PROPFIND_BODY : PROPSTAT_BODY,
      timeout: this.timeout,
      insecure: this.insecure,
    });

    if (res.status === 401 || res.status === 403) {
      throw mapError(res.status, "PROPFIND");
    }

    if (res.status === 404) {
      throw mapError(404, "PROPFIND");
    }

    if (res.status !== 207) {
      throw mapError(res.status, "PROPFIND");
    }

    return parseMultistatus(res.body.toString("utf8"));
  }

  async stat(rel) {
    const self = rel.replace(/^\/+|\/+$/g, "");
    const cached = this.mirror && this.mirror.get(self);
    if (cached) {
      return statsOf(cached.type === "directory", cached.size, cached.mtime, cached.ctime);
    }
    if (self === "" && this.mirror && this.mirror.hasSnapshot()) {
      return statsOf(true, 0, this.mirror.rootMtime, 0);
    }
    const entries = await this.propfind(self, 0);
    const target = entries.find((e) => {
      const found = toRelPath(e.href, this.basePath);

      return found === self;
    });

    if (!target) {
      throw mapError(404, "stat");
    }

    return statsOf(target.isDir, target.size, target.mtime, target.ctime);
  }

  // Mirrors fs.readdir(..., { withFileTypes: true }) closely enough for the
  // routes, which only call name/isDirectory/isFile on each entry.
  async readdir(rel) {
    const self = rel.replace(/^\/+|\/+$/g, "");
    const entries = await this.propfind(self, 1);
    const out = [];

    for (const entry of entries) {
      const child = toRelPath(entry.href, this.basePath);

      if (child === null || child === self) {
        continue;
      }

      const parent = child.includes("/")
        ? child.slice(0, child.lastIndexOf("/"))
        : "";

      if (parent !== self) {
        continue;
      }

      const name = child.slice(child.lastIndexOf("/") + 1);
      const isDir = entry.isDir;

      out.push({
        name,
        isDirectory: () => isDir,
        isFile: () => !isDir,
        isSymbolicLink: () => false,
      });
    }

    return out;
  }

  // Detach reads before changing a resource or collection. Existing callers may
  // finish their GET, but later readers must start a fresh one.
  detachReads(...rels) {
    for (const rel of rels) {
      const target = this.urlFor(rel);
      const prefix = target.endsWith("/") ? target : target + "/";
      for (const key of this._readFiles.keys()) {
        if (key === target || key.startsWith(prefix)) this._readFiles.delete(key);
      }
    }
  }

  async readFile(rel, encoding) {
    const target = this.urlFor(rel);
    const key = String(rel || "").replace(/^\/+|\/+$/g, "");
    if (this.mirror) {
      const local = await this.mirror.readBody(key);
      if (local) return encoding === "utf8" || encoding === "utf-8" ? local.toString("utf8") : local;
    }
    let pending = this._readFiles.get(target);
    if (!pending) {
      pending = (async () => {
        try {
          const res = await request("GET", target, {
            headers: this.headers(),
            timeout: this.timeout,
            insecure: this.insecure,
            maxBytes: 256 * 1024 * 1024,
          });

          if (res.status !== 200 && res.status !== 206) {
            throw mapError(res.status, "readFile");
          }
          if (res.status === 200 && this.mirror && this._readFiles.get(target) === pending) {
            await this._rememberRead(key, res);
          }
          return res.body;
        } finally {
          // A detached GET must not remove a newer GET for the same path.
          if (this._readFiles.get(target) === pending) this._readFiles.delete(target);
        }
      })();
      this._readFiles.set(target, pending);
    }
    const body = await pending;
    if (encoding === "utf8" || encoding === "utf-8") {
      return body.toString("utf8");
    }

    // Keep each caller's mutable Buffer independent, as separate GETs were.
    return Buffer.from(body);
  }

  // Keeps a fetched body when the response identifies the same version the
  // metadata describes (or newer metadata can be derived from it).
  async _rememberRead(rel, res) {
    const known = this.mirror.get(rel);
    const etag = strongEtag(res.headers.etag);
    const size = res.body.length;
    if (known && known.type === "file") {
      if (etag && known.etag && etag !== known.etag) {
        // The file changed since the last crawl; describe what was fetched.
        this.mirror.setFile(rel, { size, mtime: parseDate(res.headers["last-modified"]) || known.mtime, ctime: known.ctime, etag });
      } else if (known.size !== size) {
        return;
      }
    } else if (etag) {
      this.mirror.setFile(rel, { size, mtime: parseDate(res.headers["last-modified"]), etag });
    } else {
      return;
    }
    await this.mirror.writeBody(rel, res.body);
  }

  // A single bounded GET binds the content to its HTTP entity tag. Weak or
  // absent tags remain readable, but must never be used for guarded updates.
  async readVersioned(rel, { maxBytes = 1024 * 1024 } = {}) {
    const res = await request("GET", this.urlFor(rel), {
      headers: this.headers(), timeout: this.timeout, insecure: this.insecure, maxBytes,
    });
    if (res.status !== 200) throw mapError(res.status, "readVersioned");
    return { content: res.body.toString("utf8"), etag: res.headers.etag || null };
  }

  async conditionalWrite(rel, data, { etag, create = false } = {}) {
    if (!create && (typeof etag !== "string" || !/^"[\x21\x23-\x7e\x80-\xff]*"$/.test(etag))) {
      throw Object.assign(new Error("A strong WebDAV ETag is required for safe writes"), { code: "UNSUPPORTED" });
    }
    await this._gate();
    this.detachReads(rel);
    const res = await request("PUT", this.urlFor(rel), {
      headers: this.headers({ "Content-Type": "text/markdown; charset=utf-8",
        ...(create ? { "If-None-Match": "*" } : { "If-Match": etag }) }),
      body: Buffer.from(data, "utf8"), timeout: this.timeout, insecure: this.insecure,
    });
    if (![200, 201, 204].includes(res.status)) throw mapError(res.status, "conditionalWrite");
    if (this.mirror) this.mirror.deleteSubtree(String(rel).replace(/^\/+|\/+$/g, ""));
  }

  async access(rel) {
    await this.stat(rel);
  }

  // Returns { status, headers, stream } so callers can pipe straight to the
  // response. This is the only path attachments should travel: it forwards
  // Range, so a 500 MB PDF costs one ranged read instead of a full download.
  openReadStream(rel, options = {}) {
    const target = this.urlFor(rel);
    const url = new URL(target);
    const transport = url.protocol === "https:" ? https : http;
    const headers = this.headers();

    if (options.range) {
      headers.Range = options.range;
    } else if (options.start !== undefined) {
      const end = options.end !== undefined ? options.end : "";
      headers.Range = `bytes=${options.start}-${end}`;
    }

    if (options.ifRange) {
      headers["If-Range"] = options.ifRange;
    }

    if (options.ifNoneMatch) {
      headers["If-None-Match"] = options.ifNoneMatch;
    }

    return new Promise((resolve, reject) => {
      const req = transport.request(
        {
          method: "GET",
          hostname: url.hostname.replace(/^\[|\]$/g, ""),
          port: url.port || undefined,
          path: url.pathname + url.search,
          headers,
          agent: agentFor(url.protocol, this.insecure),
          rejectUnauthorized: !this.insecure,
        },
        (res) => resolve({ status: res.statusCode, headers: res.headers, stream: res }),
      );

      req.setTimeout(this.timeout * 3, () => {
        req.destroy(new WebdavError("WebDAV stream timed out"));
      });
      req.on("error", reject);
      req.end();
    });
  }

  // Whole-vault tree in a single PROPFIND. The per-directory walk that crawl.js
  // performs for a local vault costs one request per file and per directory
  // (1065 round-trips, 3.5s on a 1064-file vault); Depth: infinity returns the
  // same data in one round-trip.
  async listTree(options = {}) {
    const listed = await listTree(this.origin + this.basePath, {
      session: this,
      username: this.username,
      password: this.password,
      insecure: this.insecure,
      timeout: Math.max(this.timeout, 60000),
      isIgnored: options.isIgnored,
      maxDirectories: options.maxDirectories,
    });
    // Only an unfiltered complete listing describes the whole vault.
    if (!options.isIgnored) this._adoptListing(listed);
    return listed;
  }

  // --- writes ---------------------------------------------------------------
  // Implemented for parity with Node's fs, but NOT yet exercised against a real
  // server. Treat as unverified until the write probe passes.

  async writeFile(rel, data, encoding) {
    const body = Buffer.isBuffer(data)
      ? data
      : Buffer.from(String(data), encoding === "binary" ? "binary" : "utf8");
    const key = String(rel || "").replace(/^\/+|\/+$/g, "");
    const { conflict } = await this._gate(key);
    if (conflict) {
      // Another device saved this file after the snapshot this edit was based
      // on. Keep both: the server copy stays, this edit becomes a sibling.
      const copy = this._conflictPath(key);
      console.warn("[webdav] remote change detected; saving local edit as", copy);
      return this.writeFile(copy, body);
    }

    this.detachReads(rel);
    // Reads during the PUT must not be served the previous local body.
    this._invalidate(key);
    const res = await request("PUT", this.urlFor(rel), {
      headers: this.headers({ "Content-Type": "application/octet-stream" }),
      body,
      timeout: this.timeout,
      insecure: this.insecure,
    });

    if (res.status < 200 || res.status >= 300) {
      if (this.mirror) this.mirror.deleteSubtree(key);
      throw mapError(res.status, "writeFile");
    }
    // The PUT succeeded; learning the server's new ETag costs another round
    // trip, so it happens after the caller is answered. Until then the path has
    // no mirror entry and reads fall through to the server.
    const record = this._recordWrite(key, body, res).catch(() => {});
    this._pendingRecords = (this._pendingRecords || new Set()).add(record);
    record.finally(() => this._pendingRecords.delete(record));
  }

  // Test helper and shutdown aid: wait for background write bookkeeping.
  async settleRecords() {
    await Promise.all(Array.from(this._pendingRecords || []));
  }

  // WebDAV has no append. Read-modify-write is the only option and it is not
  // atomic; callers that care about durability must serialise through the
  // existing coalescer.
  async appendFile(rel, data, encoding) {
    const key = String(rel || "").replace(/^\/+|\/+$/g, "");
    if ((await this._gate(key)).conflict) {
      const err = new Error("EBUSY: file changed on another device; refresh before appending");
      err.code = "EBUSY";
      throw err;
    }
    this.detachReads(rel);
    let existing = Buffer.alloc(0);

    try {
      existing = await this.readFile(rel);
    } catch (e) {
      if (e.code !== "ENOENT") {
        throw e;
      }
    }

    const addition = Buffer.isBuffer(data)
      ? data
      : Buffer.from(String(data), encoding === "binary" ? "binary" : "utf8");

    await this.writeFile(rel, Buffer.concat([existing, addition]));
  }

  async mkdir(rel) {
    // A directory the latest listing (or this process) already knows needs no
    // MKCOL round trip; recursive mkdir before every write would otherwise cost
    // one request per path segment.
    const known = this.mirror && this.mirror.get(String(rel || "").replace(/^\/+|\/+$/g, ""));
    if (known && known.type === "directory") {
      const err = new Error("EEXIST: directory exists");
      err.code = "EEXIST";
      throw err;
    }
    await this._gate();
    this.detachReads(rel);
    const res = await request("MKCOL", this.urlFor(rel), {
      headers: this.headers(),
      timeout: this.timeout,
      insecure: this.insecure,
    });

    if (res.status === 405) {
      if (this.mirror) this.mirror.setDirectory(String(rel || "").replace(/^\/+|\/+$/g, ""), Date.now());
      // Already exists: Node's mkdir would throw EEXIST.
      const err = new Error("EEXIST: directory exists");

      err.code = "EEXIST";
      throw err;
    }

    if (res.status === 409) {
      const err = new Error("ENOENT: parent directory missing");

      err.code = "ENOENT";
      throw err;
    }

    if (res.status < 200 || res.status >= 300) {
      throw mapError(res.status, "mkdir");
    }
    if (this.mirror) this.mirror.setDirectory(String(rel || "").replace(/^\/+|\/+$/g, ""), Date.now());
  }

  // Drops mirror metadata for a changed path; the next stat asks the server
  // and the next poll restores an authoritative entry.
  _invalidate(...rels) {
    if (!this.mirror) return;
    for (const rel of rels) this.mirror.deleteSubtree(String(rel || "").replace(/^\/+|\/+$/g, ""));
  }

  async rename(fromRel, toRel_) {
    await this._gate();
    this.detachReads(fromRel, toRel_);
    this._invalidate(fromRel, toRel_);
    const res = await request("MOVE", this.urlFor(fromRel), {
      headers: this.headers({
        Destination: this.urlFor(toRel_),
        Overwrite: "T",
      }),
      timeout: this.timeout,
      insecure: this.insecure,
    });

    if (res.status === 412) {
      const err = new Error("EEXIST: destination exists");

      err.code = "EEXIST";
      throw err;
    }

    if (res.status < 200 || res.status >= 300) {
      throw mapError(res.status, "rename");
    }
  }

  async copyFile(fromRel, toRel_) {
    await this._gate();
    this.detachReads(toRel_);
    this._invalidate(toRel_);
    const res = await request("COPY", this.urlFor(fromRel), {
      headers: this.headers({
        Destination: this.urlFor(toRel_),
        Overwrite: "T",
        Depth: "0",
      }),
      timeout: this.timeout,
      insecure: this.insecure,
    });

    if (res.status >= 200 && res.status < 300) {
      return;
    }

    // OpenList/AList answers COPY with 500 regardless of Destination form, so a
    // server-side copy cannot be relied on. Fall back to read + write, which
    // costs a full transfer through this process but is correct everywhere.
    if (res.status === 500 || res.status === 405 || res.status === 501) {
      const body = await this.readFile(fromRel);

      await this.writeFile(toRel_, body);
      return;
    }

    throw mapError(res.status, "copyFile");
  }

  async unlink(rel) {
    await this._gate();
    this.detachReads(rel);
    this._invalidate(rel);
    const res = await request("DELETE", this.urlFor(rel), {
      headers: this.headers(),
      timeout: this.timeout,
      insecure: this.insecure,
    });

    if (res.status === 404) {
      throw mapError(404, "unlink");
    }

    // A 207 DELETE can contain individual failures; do not report a partial
    // deletion as success when the multistatus has not been validated.
    if (res.status === 207 || res.status < 200 || res.status >= 300) {
      throw mapError(res.status, "unlink");
    }
  }

  async rmdir(rel) {
    this.detachReads(rel);
    const children = await this.readdir(rel);
    if (children.length > 0) {
      const err = new Error("ENOTEMPTY: directory not empty");
      err.code = "ENOTEMPTY";
      throw err;
    }
    // WebDAV DELETE may recursively remove a collection. Checking first does
    // not prevent another client creating a child before DELETE arrives.
    await this.unlink(rel);
  }

  async rm(rel, options = {}) {
    this.detachReads(rel);
    if (options.recursive) {
      await this.unlink(rel);
      return;
    }

    const stats = await this.stat(rel).catch(() => null);

    if (stats && stats.isDirectory()) {
      const children = await this.readdir(rel);

      if (children.length > 0) {
        const err = new Error("ENOTEMPTY: directory not empty");

        err.code = "ENOTEMPTY";
        throw err;
      }
    }

    await this.unlink(rel);
  }

  async utimes(rel, atime, mtime) {
    await this._gate();
    this.detachReads(rel);
    const stamp = new Date(mtime instanceof Date ? mtime : mtime * 1000).toUTCString();
    const body =
      '<?xml version="1.0" encoding="utf-8"?>' +
      '<d:propertyupdate xmlns:d="DAV:"><d:set><d:prop>' +
      "<d:getlastmodified>" + stamp + "</d:getlastmodified>" +
      "</d:prop></d:set></d:propertyupdate>";

    const res = await request("PROPPATCH", this.urlFor(rel), {
      headers: this.headers({ "Content-Type": "application/xml; charset=utf-8" }),
      body,
      timeout: this.timeout,
      insecure: this.insecure,
    });

    // Many servers silently ignore or reject mtime updates; that must not fail
    // a write that otherwise succeeded, so only transport errors propagate.
    return res.status;
  }
}

module.exports = { WebdavBackend, mapError };
