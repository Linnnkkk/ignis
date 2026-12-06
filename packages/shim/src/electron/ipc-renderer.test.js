import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// ipc-renderer's sendSync routes to syncHandlers; the module top-level only
// references window inside the handlers, so stub window and console.
vi.stubGlobal("window", {
  __currentVaultId: "local-ob",
  __vaultConfig: { id: "local-ob", path: "/" },
  __obsidianVersion: "1.13.7",
  __vaultList: [{ id: "local-ob" }],
  open: vi.fn(),
});
vi.stubGlobal("console", { log: vi.fn(), warn: vi.fn(), error: vi.fn() });

const { ipcRenderer } = await import("./ipc-renderer.js");
const { vaultService } = await import("@ignis/services");

const TERMS_STRING =
  "I understand and agree that I am not allowed to distribute the Obsidian application, in any form, without explicit approval from the Obsidian team. I also understand that Obsidian is a registered trademark, and I cannot use it without explicit permission granted by the Obsidian team.";

afterEach(() => {
  vi.clearAllMocks();
});

describe("Obsidian 1.13.x startup channels", () => {
  it("terms returns the exact license string Obsidian checks at startup", () => {
    // A mismatch makes Obsidian call window.close() and abort with a blank page.
    expect(ipcRenderer.sendSync("terms")).toBe(TERMS_STRING);
  });

  it("policy allows every capability so community plugins can load", () => {
    // Obsidian calls Object.freeze() on the return value itself and then gates
    // PluginManager.enablePlugin on policy.plugins; an empty object blocks all
    // community plugins.
    const policy = ipcRenderer.sendSync("policy");
    expect(typeof policy).toBe("object");
    expect(policy.plugins).toBe(true);
    expect(policy.themes).toBe(true);
    expect(() => Object.freeze(policy)).not.toThrow();
  });

  it("is-closing and is-quitting report false so the tab can close", () => {
    expect(ipcRenderer.sendSync("is-closing")).toBe(false);
    expect(ipcRenderer.sendSync("is-quitting")).toBe(false);
  });

});

describe("Obsidian 1.12.x compatibility", () => {
  it("terms/policy keep the payload shapes 1.12.7 was verified against", () => {
    window.__obsidianVersion = "1.12.7";
    try {
      expect(ipcRenderer.sendSync("terms")).toEqual({ accepted: true });
      expect(ipcRenderer.sendSync("policy")).toBeNull();
    } finally {
      window.__obsidianVersion = "1.13.7";
    }
  });
});

describe("existing channels still work", () => {
  it("version reports the running Obsidian version", () => {
    expect(ipcRenderer.sendSync("version")).toBe("1.13.7");
  });

  it("vault reports the current vault config", () => {
    expect(ipcRenderer.sendSync("vault")).toMatchObject({
      id: "local-ob",
      path: "/",
    });
  });

  it("file-url returns the /vault-files/ prefix", () => {
    expect(ipcRenderer.sendSync("file-url")).toBe("/vault-files/local-ob/");
  });

  it("unknown channels return null instead of throwing", () => {
    expect(ipcRenderer.sendSync("no-such-channel")).toBeNull();
  });
});


describe("vault management IPC", () => {
  let list, requests, mainWindow, storage;
  const makeWindow = (search = "") => ({
    __currentVaultId: "local-ob",
    __vaultConfig: { id: "local-ob", path: "/" },
    __vaultList: [{ id: "local-ob" }, { id: "gone" }],
    dispatchEvent: vi.fn(),
    location: { search, href: "" },
  });

  beforeEach(() => {
    mainWindow = globalThis.window;
    globalThis.window = makeWindow();
    list = [{ id: "local-ob" }, { id: "newly-discovered" }];
    requests = [];
    storage = new Map([["last-vault", "local-ob"]]);
    globalThis.localStorage = {
      getItem: vi.fn(key => storage.get(key) ?? null),
      setItem: vi.fn((key, value) => storage.set(key, value)),
      removeItem: vi.fn(key => storage.delete(key)),
    };
    globalThis.XMLHttpRequest = class {
      open(method, url) {
        this.method = method;
        this.url = url;
      }
      setRequestHeader() {}
      send(body) {
        requests.push([this.method, this.url]);
        this.status = 200;
        if (this.method === "POST") {
          const { name } = JSON.parse(body);
          if (list.some(vault => vault.id === name)) this.status = 409;
          else list.push({ id: name });
        }
        this.responseText = JSON.stringify(list);
      }
    };
  });

  afterEach(() => {
    globalThis.window = mainWindow;
    delete globalThis.localStorage;
    delete globalThis.XMLHttpRequest;
    vi.restoreAllMocks();
  });

  it("gives the desktop switcher the current vaults even if the page started with an old list", () => {
    const current = ipcRenderer.sendSync("vault-list");
    expect(requests).toEqual([["GET", "/api/vault/list"]]);
    expect(Object.keys(current)).toEqual(["local-ob", "newly-discovered"]);
    expect(current["local-ob"].open).toBe(true);
    expect(window.location.href).toBe("");
  });

  it("does not recreate a deleted vault from a stale switcher", () => {
    expect(ipcRenderer.sendSync("vault-open", "/gone", false)).toBe("Vault not found");
    expect(requests).toEqual([["GET", "/api/vault/list"]]);
    expect(window.__vaultList).toEqual(list);
    expect(window.location.href).toBe("");
  });

  it("refreshes the authoritative list before opening a newly discovered vault", () => {
    expect(ipcRenderer.sendSync("vault-open", "/newly-discovered", false)).toBe(true);
    expect(requests).toEqual([["GET", "/api/vault/list"]]);
    expect(window.location.href).toBe("/?vault=newly-discovered");
  });

  it("still honors explicit create and reports an existing vault", () => {
    expect(ipcRenderer.sendSync("vault-open", "/local-ob", true)).toBe("Vault already exists");
    expect(ipcRenderer.sendSync("vault-open", "/created", true)).toBe(true);
    expect(requests).toEqual([
      ["POST", "/api/vault/create"], ["POST", "/api/vault/create"], ["GET", "/api/vault/list"],
    ]);
    expect(window.__vaultList).toContainEqual({ id: "created" });
    expect(window.location.href).toBe("/?vault=created");
  });

  it("keeps an extra window's switch inside that window without touching last-vault", () => {
    window.location.search = "?vault=local-ob&vtWindow=1";
    window.parent = { location: { href: "main" } };

    expect(ipcRenderer.sendSync("vault-open", "/newly-discovered", false)).toBe(true);
    expect(window.location.href).toBe("/?vault=newly-discovered&vtWindow=1");
    expect(window.parent.location.href).toBe("main");
    expect(localStorage.getItem).not.toHaveBeenCalled();
    expect(localStorage.setItem).not.toHaveBeenCalled();
    expect(localStorage.removeItem).not.toHaveBeenCalled();
  });

  it("keeps a slow list response from restoring a removed vault", async () => {
    let respond;
    vi.spyOn(globalThis, "fetch").mockImplementation(() => new Promise(resolve => { respond = resolve; }));
    const pending = vaultService.listVaults();
    expect(vaultService.listVaultsSync()).toEqual(list);

    respond(Response.json([{ id: "local-ob" }, { id: "gone" }]));
    await expect(pending).resolves.toEqual(list);
    expect(window.__vaultList).toEqual(list);
    expect(window.dispatchEvent).toHaveBeenCalledTimes(1);
    expect(window.dispatchEvent.mock.calls[0][0].type).toBe("ignis:vault-list-changed");
  });

  it("clears a removed current vault and prefers a surviving local vault", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json([
      { id: "webdav", remote: true }, { id: "local", remote: false },
    ]));

    await vaultService.listVaults();

    expect(window.__currentVaultId).toBe("");
    expect(window.__vaultConfig).toBeNull();
    expect(localStorage.removeItem).toHaveBeenCalledWith("last-vault");
    expect(window.location.href).toBe("/?vault=local");
  });

  it("redirects an extra window whose current vault disappeared without changing the shared selection", async () => {
    window.location.search = "?vault=local-ob&vtWindow=1";
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json([{ id: "local" }]));

    await vaultService.listVaults();

    expect(window.location.href).toBe("/?vault=local&vtWindow=1");
    expect(window.__vaultConfig).toBeNull();
    expect(localStorage.getItem).not.toHaveBeenCalled();
    expect(localStorage.setItem).not.toHaveBeenCalled();
    expect(localStorage.removeItem).not.toHaveBeenCalled();
  });

  it("does not turn Obsidian's remove registration action into disk deletion", () => {
    expect(ipcRenderer.sendSync("vault-remove", "/newly-discovered")).toBe(false);
    expect(requests).toEqual([]);
  });
});


describe("upstream requestUrl regressions", () => {
let proxied;

beforeEach(() => {
  proxied = [];

  globalThis.window = {
    location: { origin: "https://ignis.test" },
    __originalFetch: async (url, opts) => {
      proxied.push(JSON.parse(opts.body));

      return {
        ok: true,
        json: async () => ({ status: 200, headers: {}, body: "" }),
      };
    },
  };
});

afterEach(() => {
  delete globalThis.window;
  vi.restoreAllMocks();
});

function requestUrl(request) {
  return new Promise((resolve) => {
    ipcRenderer.once("req-1", (event, reply) => resolve(reply));
    ipcRenderer.send("request-url", "req-1", request);
  });
}

describe("a requestUrl call through IPC", () => {
  it("sends its contentType as a Content-Type header", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});

    await requestUrl({
      url: "https://api.example.test/annotations",
      method: "POST",
      contentType: "application/json",
      body: "{}",
    });

    expect(proxied[0].headers).toEqual({
      "Content-Type": "application/json",
      "user-agent": expect.any(String),
    });
  });
});

describe("a failed requestUrl call through IPC", () => {
  it("replies with the proxy's Error and code", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    window.__originalFetch = async () => ({
      ok: false,
      json: async () => ({
        error: "Upstream connection failed (ECONNREFUSED)",
        code: "ECONNREFUSED",
      }),
    });

    const reply = await requestUrl({ url: "https://api.example.test/item" });

    expect(reply.error).toBeInstanceOf(Error);
    expect(reply.error.message).toBe(
      "Upstream connection failed (ECONNREFUSED)",
    );
    expect(reply.error.code).toBe("ECONNREFUSED");
  });
});

describe("the request-url log line", () => {
  it("names the channel without the request's headers or body", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    await requestUrl({
      url: "https://api.example.test/login",
      method: "POST",
      headers: { Authorization: "Bearer SECRET" },
      body: '{"password":"SECRET"}',
    });

    expect(log).toHaveBeenCalledWith("[shim:ipcRenderer] send:", "request-url");
    expect(JSON.stringify(log.mock.calls)).not.toContain("SECRET");
  });
});


describe("the policy answer", () => {
  it("carries the same values flat and under policy", () => {
    vi.spyOn(console, "log").mockImplementation(() => {});

    const answer = ipcRenderer.sendSync("policy");
    const sharedKeys = ["plugins", "themes", "snippets", "devTools", "insider"];

    for (const key of sharedKeys) {
      expect(answer[key]).toBe(true);
      expect(answer.policy[key]).toBe(answer[key]);
    }
  });
});

describe("the plugin-script-root channel", () => {
  it("answers null without the unhandled-channel warning", () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(ipcRenderer.sendSync("plugin-script-root")).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });
});

});

describe("trash channel", () => {
  beforeEach(() => {
    vi.stubGlobal("window", { __vaultConfig: { id: "local-ob", path: "/" } });
  });

  it("hands the vault-relative path to the visible bin", async () => {
    const { fsShim } = await import("../fs/index.js");
    const spy = vi.spyOn(fsShim, "_trashToBin").mockReturnValue(true);

    expect(ipcRenderer.sendSync("trash", "/sub/日记.md")).toBe(true);
    expect(spy).toHaveBeenCalledWith("sub/日记.md");
    spy.mockRestore();
  });

  it("puts the file in the vault's .trash when the bin refuses it", async () => {
    const { fsShim } = await import("../fs/index.js");
    const spy = vi.spyOn(fsShim, "_trashToBin").mockReturnValue(false);
    const trashLocal = vi.fn().mockResolvedValue(undefined);
    window.app = { vault: { adapter: { trashLocal } } };

    expect(ipcRenderer.sendSync("trash", "/sub/日记.md")).toBe(true);
    expect(trashLocal).toHaveBeenCalledWith("sub/日记.md");
    spy.mockRestore();
  });

  it("reports failure when the bin refuses and no .trash is available", async () => {
    const { fsShim } = await import("../fs/index.js");
    const spy = vi.spyOn(fsShim, "_trashToBin").mockReturnValue(false);

    expect(ipcRenderer.sendSync("trash", "/sub/日记.md")).toBe(false);
    spy.mockRestore();
  });

  it("never trashes the vault root", async () => {
    const { fsShim } = await import("../fs/index.js");
    const spy = vi.spyOn(fsShim, "_trashToBin").mockReturnValue(true);

    expect(ipcRenderer.sendSync("trash", "/")).toBe(false);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe("the adblock channels", () => {
  it("answer Obsidian's defaults and keep values sent to them", () => {
    vi.spyOn(console, "log").mockImplementation(() => {});

    expect(ipcRenderer.sendSync("adblock-lists")).toEqual([
      "https://easylist.to/easylist/easylist.txt",
      "https://easylist.to/easylist/easyprivacy.txt",
    ]);
    expect(ipcRenderer.sendSync("adblock-frequency")).toBe(4);

    ipcRenderer.sendSync("adblock-lists", ["https://lists.example.test/a.txt"]);
    ipcRenderer.sendSync("adblock-frequency", 12);

    expect(ipcRenderer.sendSync("adblock-lists")).toEqual([
      "https://lists.example.test/a.txt",
    ]);
    expect(ipcRenderer.sendSync("adblock-frequency")).toBe(12);
  });
});
