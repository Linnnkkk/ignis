const express = require("express");
const path = require("path");
const config = require("../config");
const { writeCoalescer, resolveVaultPath } = require("@ignis/server-core");

function vaultPathFor(segment) {
  try {
    return config.getVaultPath(decodeURIComponent(segment));
  } catch {
    return null;
  }
}

function resolveRequestedPath(vaultPath, segments) {
  try {
    const relPath = segments.map(decodeURIComponent).join("/");

    return resolveVaultPath(vaultPath, relPath);
  } catch {
    return null;
  }
}

// Serve vault files for resource URLs (images, attachments, etc.)
// Vault ID is the first path segment: /vault-files/<vault-id>/path/to/file
function serveVaultFile(req, res, next) {
  // ★ Vitreus：库里的文件与 App 同源。HTML/SVG 一旦被当网页打开（iframe、网页查看器），
  //   沙箱让它成为无来源页面、不执行脚本，碰不到笔记和接口；图片/附件/PDF 不受影响。
  res.setHeader("Content-Security-Policy", "sandbox");
  res.setHeader("X-Content-Type-Options", "nosniff");

  // Extract vault ID from the first path segment
  const parts = req.path.split("/").filter(Boolean);

  if (parts.length === 0) {
    return res.status(400).json({ error: "Missing vault ID" });
  }

  const vaultPath = vaultPathFor(parts[0]);

  if (!vaultPath) {
    return res.status(404).json({ error: "Vault not found" });
  }

  const segments = parts.slice(1);
  const resolved = resolveRequestedPath(vaultPath, segments);

  if (!resolved) {
    return res
      .status(403)
      .json({ error: "Path traversal rejected", code: "EACCES" });
  }

  const buffered = writeCoalescer.getPending(resolved);

  // Serve buffered content if exists.
  if (buffered) {
    const body = writeCoalescer.pendingBuffer(buffered.data, buffered.encoding);

    const ext = path.extname(resolved);

    if (ext) {
      res.type(ext);
    }

    return res.send(body);
  }

  // ★ Vitreus：WebDAV 库没有本地文件，图片/附件从远端流式读，透传 Range 与缓存校验头
  const remote = require("../webdav/registry").backendForVaultId(decodeURIComponent(parts[0]));

  if (remote) {
    if (segments.length === 0) {
      return res.sendStatus(403);
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      return res.sendStatus(405);
    }

    const relPath = path.relative(vaultPath, resolved).split(path.sep).join("/");
    remote.openReadStream(relPath, {
      range: req.headers.range,
      ifRange: req.headers["if-range"],
      ifNoneMatch: req.headers["if-none-match"],
    }).then(({ status, headers, stream }) => {
      res.status(status);
      for (const header of ["content-length", "content-range", "accept-ranges", "etag", "last-modified", "cache-control"]) {
        if (headers[header]) res.setHeader(header, headers[header]);
      }
      if (status === 200 || status === 206) res.type(path.extname(resolved) || ".bin");
      stream.on("error", () => res.destroy());
      res.on("close", () => stream.destroy());
      if (req.method === "HEAD") {
        stream.destroy();
        return res.end();
      }
      stream.pipe(res);
    }).catch(next);
    return;
  }

  // Rewrite req.url to strip the vault ID prefix, then serve statically
  req.url = "/" + segments.join("/");
  // don't serve index.html for directories
  express.static(vaultPath, { index: false })(req, res, next);
}

module.exports = serveVaultFile;
