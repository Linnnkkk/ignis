import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";

describe("resolveVaultId", () => {
  const storage = new Map();
  const requests = [];
  const replacements = [];
  let infoStatus = 200;

  class FakeXHR {
    open(method, url) {
      this.url = url;
    }

    send() {
      requests.push(this.url);
      this.status = infoStatus;
      this.responseText = JSON.stringify({ id: "Abra", trustPlugins: true });
    }
  }

  const stubs = {
    window: globalThis,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    document: { body: { classList: { contains: () => false } } },
    location: {
      origin: "http://localhost",
      href: "http://localhost/",
      search: "",
    },
    history: { replaceState: (_state, _title, url) => replacements.push(url) },
    localStorage: {
      getItem: (k) => {
        if (k === "last-vault" && globalThis.location.search.includes("vtWindow=1")) {
          throw new Error("Additional windows must never read last-vault");
        }
        return storage.get(k) ?? null;
      },
      setItem: (k, v) => storage.set(k, v),
      removeItem: (k) => storage.delete(k),
    },
    XMLHttpRequest: FakeXHR,
  };

  let resolveVaultId;

  beforeAll(async () => {
    Object.assign(globalThis, stubs);
    ({ resolveVaultId } = await import("./init.js"));
  });

  afterAll(() => {
    for (const key of Object.keys(stubs)) {
      delete globalThis[key];
    }
  });

  beforeEach(() => {
    storage.clear();
    requests.length = 0;
    replacements.length = 0;
    infoStatus = 200;
    globalThis.location.search = "";
    delete globalThis.__currentVaultId;
  });

  it("takes the vault from the URL without asking the server", () => {
    globalThis.location.search = "?vault=Work";
    resolveVaultId();

    expect(globalThis.__currentVaultId).toBe("Work");
    expect(requests).toEqual([]);
  });

  it("falls back to the last opened vault without asking the server", () => {
    storage.set("last-vault", "Saved");
    resolveVaultId();

    expect(globalThis.__currentVaultId).toBe("Saved");
    expect(requests).toEqual([]);
  });

  it("asks the server for its default vault when neither is known", () => {
    resolveVaultId();

    expect(requests).toEqual(["/api/vault/info"]);
    expect(globalThis.__currentVaultId).toBe("Abra");
  });

  it("passes the extra window flag to the info fallback without reading last-vault", () => {
    globalThis.location.search = "?vtWindow=1";
    storage.set("last-vault", "Saved");

    resolveVaultId();

    expect(globalThis.__currentVaultId).toBe("Abra");
    expect(requests).toEqual(["/api/vault/info?vtWindow=1"]);
  });

  it("rewrites a deleted explicit vault to a surviving local vault and drops the old file target", () => {
    globalThis.location.search = "?vault=Gone&vtWindow=1&file=Note.md&workspace=old";

    resolveVaultId([{ id: "Remote", remote: true }, { id: "Local", remote: false }]);

    expect(globalThis.__currentVaultId).toBe("Local");
    expect(globalThis.__workspaceName).toBe("");
    expect(replacements).toEqual(["/?vault=Local&vtWindow=1"]);
  });

  it("keeps an existing remote vault selected when explicitly requested", () => {
    globalThis.location.search = "?vault=Remote&vtLocalFallback=Local";

    resolveVaultId([{ id: "Remote", remote: true }, { id: "Local", remote: false }]);

    expect(globalThis.__currentVaultId).toBe("Remote");
    expect(replacements).toEqual([]);
  });

  it("leaves the id empty when the server has no vault", () => {
    infoStatus = 404;
    resolveVaultId();

    expect(globalThis.__currentVaultId).toBe("");
  });
});
