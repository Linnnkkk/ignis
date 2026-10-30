// Turns fs change announcements into Obsidian vault events.
//
// The shim keeps its own metadata/content caches so fs calls return fresh data,
// but nothing told Obsidian itself. Its file explorer and open editors only
// update from vault events, so without this a remote (or external) change stayed
// invisible until the vault was reopened.

import { TFile, TFolder } from "obsidian";

const EVENT = "ignis:fs-event";

export function installVaultEvents(app) {

  function fileAt(path) {
    return app.vault.getAbstractFileByPath(path);
  }

  // Obsidian compares the class instance in its handlers, so a plain object is
  // not enough: build the matching instance and fill the fields it reads.
  function makeFile(path) {
    const name = path.slice(path.lastIndexOf("/") + 1);
    const file = new TFile();
    file.path = path;
    file.name = name;
    file.basename = name.replace(/\.[^.]+$/, "");
    file.extension = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : "";
    file.parent = fileAt(path.slice(0, Math.max(0, path.lastIndexOf("/")))) || null;
    file.stat = { ctime: Date.now(), mtime: Date.now(), size: 0 };
    return file;
  }

  function makeFolder(path) {
    const folder = new TFolder();
    folder.path = path;
    folder.name = path.slice(path.lastIndexOf("/") + 1);
    folder.children = [];
    folder.parent = fileAt(path.slice(0, Math.max(0, path.lastIndexOf("/")))) || null;
    return folder;
  }

  function onEvent(event) {
    const { type, path } = event.detail || {};
    if (!path) {
      return;
    }

    try {
      if (type === "deleted") {
        // The stale index still holds the node, which is exactly what the
        // handler needs to remove it.
        const existing = fileAt(path);
        app.vault.trigger("delete", existing || { path });
        return;
      }
      if (type === "folder-created") {
        app.vault.trigger("create", fileAt(path) || makeFolder(path));
        return;
      }
      if (type === "created") {
        app.vault.trigger("create", fileAt(path) || makeFile(path));
        return;
      }
      if (type === "modified") {
        const existing = fileAt(path);
        if (existing) {
          app.vault.trigger("modify", existing);
        }
      }
    } catch (error) {
      console.error("[ignis-bridge] vault event failed:", error);
    }
  }

  window.addEventListener(EVENT, onEvent);

  return () => window.removeEventListener(EVENT, onEvent);
}
