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

  it("adblock channels return an empty list and zero frequency", () => {
    expect(ipcRenderer.sendSync("adblock-lists")).toEqual([]);
    expect(ipcRenderer.sendSync("adblock-frequency")).toBe(0);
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

    expect(proxied[0].headers).toEqual({ "Content-Type": "application/json" });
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
