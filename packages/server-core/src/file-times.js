function creationTime(stat, mtime = stat.mtimeMs) {
  return stat.birthtimeMs > 0
    ? Math.min(stat.birthtimeMs, mtime) // don't allow creation time after modification time
    : mtime;
}

module.exports = { creationTime };
