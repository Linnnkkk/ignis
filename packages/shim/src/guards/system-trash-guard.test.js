import { describe, it, expect } from "vitest";
import { installSystemTrashGuard } from "./system-trash-guard.js";

function platform() {
  return {
    isAndroidApp: false,
    get canUseSystemTrash() {
      return !this.isAndroidApp;
    },
  };
}

describe("installSystemTrashGuard", () => {
  it("keeps the system trash for a local vault, which has the Vitreus bin", () => {
    const Platform = platform();

    installSystemTrashGuard({ Platform }, () => ({ id: "local", remote: false }));

    expect(Platform.canUseSystemTrash).toBe(true);
  });

  it("turns the system trash off for a WebDAV vault, which uses .trash", () => {
    const Platform = platform();

    installSystemTrashGuard({ Platform }, () => ({ id: "dav", remote: true }));

    expect(Platform.canUseSystemTrash).toBe(false);
  });

  it("turns it off while the vault is unknown", () => {
    const Platform = platform();

    installSystemTrashGuard({ Platform }, () => undefined);

    expect(Platform.canUseSystemTrash).toBe(false);
  });

  it("follows the vault when it changes", () => {
    const Platform = platform();
    let config = { remote: true };

    installSystemTrashGuard({ Platform }, () => config);
    expect(Platform.canUseSystemTrash).toBe(false);
    config = { remote: false };
    expect(Platform.canUseSystemTrash).toBe(true);
  });
});
