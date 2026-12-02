// Obsidian names a dropped PNG/JPEG "Pasted image <time>" unless Electron gives it
// a disk path, which a browser never can. Files dropped from another app carry
// their real name, so during a drop hand Obsidian a copy without the image type:
// the name, extension and bytes stay, and only the "Pasted image" rename is skipped.
// Pasted screenshots are untouched.
const RENAMED_TYPES = new Set(["image/png", "image/jpeg"]);

export function keepDroppedName(file, event) {
  if (
    !file ||
    !event ||
    event.type !== "drop" ||
    !RENAMED_TYPES.has(file.type) ||
    !/[^./]\.[^./]+$/.test(file.name || "")
  ) {
    return file;
  }

  return new File([file], file.name, { lastModified: file.lastModified });
}

export function installDropFileNames() {
  const proto = window.DataTransferItem?.prototype;
  const native = proto?.getAsFile;

  if (typeof native !== "function" || native.__vitreusDropNames) {
    return;
  }

  const getAsFile = function () {
    return keepDroppedName(native.call(this), window.event);
  };

  getAsFile.__vitreusDropNames = true;
  proto.getAsFile = getAsFile;
}

// A file dropped where nothing takes it (margins, tab bar, ribbon) would make the
// WebView navigate to that file and replace the whole app. Cancelling both events
// stops that; drop zones on elements still see the drop first. dropEffect is left
// alone: Obsidian's own window listeners run after this one and decide it.
export function blockFileNavigation(event) {
  const types = event.dataTransfer?.types;

  if (types && Array.from(types).includes("Files")) {
    event.preventDefault();
  }
}

export function installFileDropGuard() {
  window.addEventListener("dragover", blockFileNavigation);
  window.addEventListener("drop", blockFileNavigation);
}
