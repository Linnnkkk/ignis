export const shellShim = {
  openExternal(url) {
    window.open(url, "_blank");
    return Promise.resolve();
  },

  openPath(filePath) {
    console.log("[shim:shell] openPath (stub):", filePath);
    return Promise.resolve("");
  },

  showItemInFolder(filePath) {
    if (typeof window.vtClip?.reveal === "function") {
      window.vtClip.reveal(String(filePath), window.__currentVaultId || "");
    } else {
      window.alert("当前连接无法打开文件所在位置，请在存储笔记的设备上使用文件管理器。");
    }
  },
};
