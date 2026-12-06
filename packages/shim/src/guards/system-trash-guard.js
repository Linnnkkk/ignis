// Obsidian 1.15 moves "system trash" deletes to .trash only when Platform.canUseSystemTrash is
// false; when it is true and the system trash refuses, the delete fails with a notice instead.
// ★ Vitreus：本地库的“系统回收站”就是可见的「Vitreus 回收站」（服务端 /api/fs/trash），保留它；
//   WebDAV 远程库没有这个回收站（服务端答 409），关掉，让 Obsidian 直接放进库里的 .trash。
export function installSystemTrashGuard(obsidian, vaultConfig = () => window.__vaultConfig) {
  Object.defineProperty(obsidian.Platform, "canUseSystemTrash", {
    get: () => vaultConfig()?.remote === false,
    configurable: true,
  });
}
