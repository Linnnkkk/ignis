import { Notice } from "obsidian";

function getVaultId() {
  return window.__currentVaultId || "";
}

function triggerDownload(endpoint, filePath, downloadName) {
  const vaultId = getVaultId();
  const url =
    `/api/fs/${endpoint}` +
    `?vault=${encodeURIComponent(vaultId)}` +
    `&path=${encodeURIComponent(filePath)}`;

  const a = document.createElement("a");
  a.href = url;
  a.download = downloadName;
  a.click();
}

async function copyIgnisUrl(file) {
  const url =
    `${window.location.origin}/?vault=${encodeURIComponent(getVaultId())}` +
    `&file=${encodeURIComponent(file.path)}`;

  const copied = await writeToClipboard(url);

  new Notice(copied ? "Ignis URL copied" : `Ignis URL: ${url}`);
}

// navigator.clipboard needs a secure context; the execCommand path also copies on plain HTTP.
async function writeToClipboard(text) {
  if (window.isSecureContext && navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // A rejected write (no focus, denied permission) falls through to execCommand.
    }
  }

  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();

  let ok = false;

  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }

  textarea.remove();
  return ok;
}

function showFilePicker(app, targetFolder = null) {
  const input = document.createElement("input");
  input.type = "file";
  input.multiple = true;
  input.style.display = "none";

  input.addEventListener("change", async () => {
    const files = Array.from(input.files || []);
    if (files.length === 0) return;

    const folder = targetFolder || app.vault.getRoot();
    const folderPath = folder.path;

    new Notice(`Uploading ${files.length} file(s)...`);

    let successCount = 0;
    let errorCount = 0;

    for (const file of files) {
      try {
        const arrayBuffer = await file.arrayBuffer();
        const targetPath = folderPath
          ? `${folderPath}/${file.name}`
          : file.name;

        await app.vault.createBinary(targetPath, arrayBuffer);
        successCount++;
      } catch (e) {
        console.error("[ignis-bridge] Upload failed:", file.name, e);
        errorCount++;
      }
    }

    if (successCount > 0) {
      new Notice(`Uploaded ${successCount} file(s) successfully`);
    }

    if (errorCount > 0) {
      new Notice(`Failed to upload ${errorCount} file(s)`, 5000);
    }

    input.remove();
  });

  document.body.appendChild(input);
  input.click();
}

function addFileMenuItems(menu, file) {
  menu.addItem((item) => {
    item
      .setTitle("Download")
      .setIcon("download")
      .onClick(() => triggerDownload("download", file.path, file.name));
  });

  // add to "Copy path" submenu
  menu.addItem((item) => {
    item
      .setSection("info.copy")
      .setTitle("as Ignis URL")
      .setIcon("link")
      .onClick(() => copyIgnisUrl(file));
  });
}

function addFolderMenuItems(menu, folder, app) {
  menu.addItem((item) => {
    item
      .setTitle("Download as ZIP")
      .setIcon("download")
      .onClick(() =>
        triggerDownload("download-zip", folder.path, `${folder.name}.zip`),
      );
  });

  menu.addItem((item) => {
    item
      .setTitle("Upload file")
      .setIcon("upload")
      .onClick(() => showFilePicker(app, folder));
  });
}

// Entries must be captured during drop: browsers clear DataTransfer after dispatch.
function installFolderDrop(app, notify = (text) => new Notice(text), host = window) {
  let busy = false;
  let disposed = false;
  function entriesFor(event) {
    if (app.dragManager?.draggable || !event.target?.closest?.('.nav-files-container')) return [];
    return Array.from(event.dataTransfer?.items || [])
      .filter((item) => item.kind === 'file')
      .map((item) => item.webkitGetAsEntry?.()).filter(Boolean);
  }
  function over(event) {
    if (app.dragManager?.draggable || !event.target?.closest?.('.nav-files-container')) return;
    if (Array.from(event.dataTransfer?.types || []).includes('Files')) event.preventDefault();
  }
  async function drop(event) {
    const entries = entriesFor(event);
    if (!entries.some((entry) => entry.isDirectory)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (busy) { notify('正在导入文件夹，请等待完成'); return; }
    busy = true;
    const vault = app.vault;
    const vaultId = window.__currentVaultId;
    const row = event.target.closest('[data-path]');
    const item = row ? vault.getAbstractFileByPath(row.getAttribute('data-path')) : null;
    const folder = item ? (Array.isArray(item.children) ? item : item.parent) : vault.getRoot();
    const base = folder?.path === '/' ? '' : folder?.path || '';
    const current = () => {
      if (disposed || app.vault !== vault || window.__currentVaultId !== vaultId) throw new Error('笔记库已切换，导入停止');
    };
    let written = 0, skipped = 0;
    try {
      const plan = [];
      let bytes = 0;
      async function walk(entry, parent) {
        if (!entry.name || /[\\/\u0000]/.test(entry.name) || entry.name === '.' || entry.name === '..') throw new Error('无效的文件名');
        const path = parent ? parent + '/' + entry.name : entry.name;
        if (plan.length >= 5000) throw new Error('文件夹超过5000项，请分批导入');
        if (entry.isDirectory) {
          plan.push({ path, directory: true });
          const reader = entry.createReader();
          for (;;) {
            const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
            current();
            if (!batch.length) break;
            for (const child of batch) await walk(child, path);
          }
        } else if (entry.isFile) {
          const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
          current();
          bytes += file.size;
          if (bytes > 512 * 1024 * 1024) throw new Error('导入内容超过512 MiB，请分批导入');
          plan.push({ path, file });
        } else throw new Error('不支持的文件类型');
      }
      // Check all names before writing; a conflicting root is skipped as a whole.
      for (const entry of entries) {
        current();
        const target = base ? base + '/' + entry.name : entry.name;
        if (vault.getAbstractFileByPath(target)) { skipped++; continue; }
        await walk(entry, base);
      }
      notify('正在导入文件夹…');
      for (const node of plan) {
        current();
        if (await vault.adapter.exists(node.path)) throw new Error('目标已存在，停止导入以避免覆盖');
        current();
        if (node.directory) await vault.createFolder(node.path);
        else {
          const data = await node.file.arrayBuffer();
          current();
          await vault.createBinary(node.path, data);
        }
        written++;
      }
      notify(`导入完成：${written}项${skipped ? '，跳过' + skipped + '个同名目标' : ''}`);
    } catch (error) {
      console.error('[ignis-bridge] Folder import failed:', error);
      notify(`文件夹导入中止，已导入${written}项：${error.message}`);
    } finally { busy = false; }
  }
  host.addEventListener('dragover', over, true);
  host.addEventListener('drop', drop, true);
  return () => {
    disposed = true;
    host.removeEventListener('dragover', over, true);
    host.removeEventListener('drop', drop, true);
  };
}

export { showFilePicker, addFileMenuItems, addFolderMenuItems, installFolderDrop };
