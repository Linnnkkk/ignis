import { EventEmitter } from "./events.js";

// The page cannot start programs. Answer the way Node does when a program is
// missing (ENOENT), so plugins take their own "not installed" path instead of
// breaking on an unexpected throw, and say so in words a user can act on.

const PANDOC_HINT = "Vitreus 暂不支持 Pandoc。导出 PDF 可用 Obsidian 自带的“导出为 PDF”。";
const noticed = new Set();

export function programName(command) {
  const first = String(command ?? "").trim().match(/^(?:"([^"]*)"|'([^']*)'|(\S+))/);
  const token = first ? first[1] ?? first[2] ?? first[3] : "";
  return token.split(/[\\/]/).pop().replace(/\.exe$/i, "");
}

function missing(program, syscall, args = []) {
  const name = program || "?";
  const message =
    name.toLowerCase() === "pandoc"
      ? PANDOC_HINT
      : `Vitreus 不能运行外部程序“${name}”：这个插件功能需要电脑上的命令行程序。`;
  const error = new Error(message);
  error.code = "ENOENT";
  error.errno = -2;
  error.syscall = `${syscall} ${name}`;
  error.path = name;
  error.spawnargs = args;

  if (name.toLowerCase() === "pandoc" && !noticed.has(name)) {
    noticed.add(name);
    try {
      new window.__ignis.obsidian.Notice(PANDOC_HINT, 8000);
    } catch {}
  }

  return error;
}

function stream() {
  const s = new EventEmitter();
  s.setEncoding = () => s;
  s.pipe = (dest) => dest;
  s.resume = () => s;
  s.pause = () => s;
  s.destroy = () => s;
  return s;
}

function failedChild(error) {
  const child = new EventEmitter();
  child.pid = undefined;
  child.exitCode = null;
  child.killed = false;
  child.stdout = stream();
  child.stderr = stream();
  child.stdin = Object.assign(stream(), { write: () => false, end: () => {} });
  child.kill = () => false;
  setTimeout(() => {
    child.emit("error", error);
    child.emit("close", -2, null);
  }, 0);
  return child;
}

function lastCallback(args) {
  for (let i = args.length - 1; i >= 0; i--) {
    if (typeof args[i] === "function") return args[i];
  }
  return null;
}

export function exec(command, ...rest) {
  const error = missing(programName(command), "spawn /bin/sh", [command]);
  const cb = lastCallback(rest);
  const child = failedChild(error);
  if (cb) setTimeout(() => cb(error, "", ""), 0);
  return child;
}

export function execFile(file, ...rest) {
  const args = Array.isArray(rest[0]) ? rest[0] : [];
  const error = missing(programName(file), "spawn", args);
  const cb = lastCallback(rest);
  const child = failedChild(error);
  if (cb) setTimeout(() => cb(error, "", ""), 0);
  return child;
}

export function spawn(file, args) {
  return failedChild(missing(programName(file), "spawn", Array.isArray(args) ? args : []));
}

export function execSync(command) {
  throw missing(programName(command), "spawnSync /bin/sh", [command]);
}

export function execFileSync(file, args) {
  throw missing(programName(file), "spawnSync", Array.isArray(args) ? args : []);
}

export function spawnSync(file, args) {
  const error = missing(programName(file), "spawnSync", Array.isArray(args) ? args : []);
  return { pid: 0, output: null, stdout: null, stderr: null, status: null, signal: null, error };
}

export function fork(modulePath) {
  return failedChild(missing(String(modulePath ?? ""), "fork"));
}
