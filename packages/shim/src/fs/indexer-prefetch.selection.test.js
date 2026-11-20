import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { prefetchVaultContent } from "./indexer-prefetch.js";

const MB = 1024 * 1024;

// Every selection rule.
const tree = {
  ".obsidian/app.json": { type: "file", size: 100 },
  ".obsidian/community-plugins.json": { type: "file", size: 50 },
  ".obsidian/plugins/big/main.js": { type: "file", size: 2 * MB },
  ".obsidian/plugins/big/manifest.json": { type: "file", size: 80 },
  ".obsidian/plugins/big/styles.css": { type: "file", size: 200 },
  ".obsidian/plugins/big/data.json": { type: "file", size: 300 * 1024 },
  "Note.md": { type: "file", size: 100 },
  "Big.md": { type: "file", size: 600 * 1024 },
  "plugins/fake/main.js": { type: "file", size: 100 },
  somedir: { type: "directory" },
};

let fetchCalls;

function makeCache() {
  const store = new Map();

  return {
    store,
    pathUpdates: () => 0,
    setFromServer: (path, content) => {
      store.set(path, content);
      return true;
    },
  };
}

beforeEach(() => {
  fetchCalls = [];
  globalThis.fetch = vi.fn(async (url, init) => {
    const paths = JSON.parse(init.body).paths;
    fetchCalls.push(paths);

    const files = {};

    for (const p of paths) {
      files[p] = "content:" + p;
    }

    return { ok: true, json: async () => ({ files }) };
  });
});

afterEach(() => {
  delete globalThis.fetch;
  vi.restoreAllMocks();
});

describe("enabled plugin startup selection", () => {
  it("falls back to all plugins if the enablement list changes during its read", async () => {
    const listPath = ".obsidian/community-plugins.json";
    const pluginPath = ".obsidian/plugins/off/data.json";
    let version = 0;
    const cache = makeCache();
    cache.pathUpdates = path => path === listPath ? version : 0;
    const requests = [];
    globalThis.fetch = vi.fn(async (_url, init) => {
      const paths = JSON.parse(init.body).paths;
      requests.push(...paths);
      version++;
      return { ok: true, json: async () => ({ files: Object.fromEntries(paths.map(p => [p, p === listPath ? '[]' : "fresh"])) }) };
    });
    await prefetchVaultContent("v", { [listPath]: { type: "file", size: 2 }, [pluginPath]: { type: "file", size: 10 } }, cache, { enabledPluginsOnly: true }).bulk;
    expect(requests).toContain(pluginPath);
  });
  it.each(['["on"]', '[]', 'invalid', '{}', '[1]', '["../off"]'])("uses a valid live list or preserves full warmup: %s", async list => {
    const listPath = ".obsidian/community-plugins.json";
    const paths = [listPath, ...["on", "off"].flatMap(id => ["main.js", "styles.css", "data.json", "manifest.json"].map(name => `.obsidian/plugins/${id}/${name}`)), "Note.md"];
    const t = Object.fromEntries(paths.map(p => [p, { type: "file", size: 10 }]));
    const requests = [];
    globalThis.fetch = vi.fn(async (url, init) => {
      if (url === "/api/fs/batch-read") {
        const batch = JSON.parse(init.body).paths;
        requests.push(...batch);
        const body = p => p === listPath ? list
          : p.endsWith("/manifest.json") ? JSON.stringify({ id: p.split("/")[2] }) : "fresh";
        return { ok: true, json: async () => ({ files: Object.fromEntries(batch.map(p => [p, body(p)])) }) };
      }
      const p = new URL(url, "http://test").searchParams.get("path");
      requests.push(p);
      return { ok: true, status: 200, headers: { get: () => "" }, text: async () => "bundle" };
    });
    const cache = makeCache();
    await prefetchVaultContent("v", t, cache, { enabledPluginsOnly: true }).bulk;
    const valid = list === '["on"]' || list === '[]';
    expect(requests.includes(".obsidian/plugins/off/main.js")).toBe(!valid);
    expect(requests.includes(".obsidian/plugins/off/data.json")).toBe(!valid);
    expect(requests.includes(".obsidian/plugins/on/main.js")).toBe(list !== '[]');
    expect(requests).toContain(".obsidian/plugins/off/manifest.json");
    expect(requests).toContain("Note.md");
    expect(cache.store.get(listPath)).toBe(list);
    if (valid) expect(requests.filter(p => p === listPath)).toHaveLength(1);
  });
});

describe("enabled plugin ids versus folder names", () => {
  const listPath = ".obsidian/community-plugins.json";
  function run(manifests, list) {
    const folders = Object.keys(manifests);
    const paths = [listPath, ...folders.flatMap(f => ["main.js", "data.json", "manifest.json"].map(n => `.obsidian/plugins/${f}/${n}`))];
    const t = Object.fromEntries(paths.map(p => [p, { type: "file", size: 10 }]));
    const requests = [];
    globalThis.fetch = vi.fn(async (url, init) => {
      if (url === "/api/fs/batch-read") {
        const batch = JSON.parse(init.body).paths;
        requests.push(...batch);
        const body = p => p === listPath ? list
          : p.endsWith("/manifest.json") ? manifests[p.split("/")[2]] : "fresh";
        return { ok: true, json: async () => ({ files: Object.fromEntries(batch.map(p => [p, body(p)])) }) };
      }
      requests.push(new URL(url, "http://test").searchParams.get("path"));
      return { ok: true, status: 200, headers: { get: () => "" }, text: async () => "bundle" };
    });
    return prefetchVaultContent("v", t, makeCache(), { enabledPluginsOnly: true }).bulk.then(() => requests);
  }

  it("warms an enabled plugin whose folder name differs from its id", async () => {
    // Real vault: folder "Components" holds id "components"; folder "obsidian-form-flow" holds "form-flow".
    const requests = await run({
      Components: JSON.stringify({ id: "components" }),
      "obsidian-form-flow": JSON.stringify({ id: "form-flow" }),
      disabled: JSON.stringify({ id: "disabled" }),
    }, '["components","form-flow"]');
    expect(requests).toContain(".obsidian/plugins/Components/main.js");
    expect(requests).toContain(".obsidian/plugins/obsidian-form-flow/main.js");
    expect(requests).toContain(".obsidian/plugins/obsidian-form-flow/data.json");
    expect(requests).not.toContain(".obsidian/plugins/disabled/main.js");
    expect(requests).toContain(".obsidian/plugins/disabled/manifest.json");
    expect(requests.filter(p => p === listPath)).toHaveLength(1);
  });

  it("keeps a plugin warm when its manifest is unreadable or lacks an id", async () => {
    const requests = await run({ broken: "{not json", noid: "{}", off: JSON.stringify({ id: "off" }) }, "[]");
    expect(requests).toContain(".obsidian/plugins/broken/main.js");
    expect(requests).toContain(".obsidian/plugins/noid/main.js");
    expect(requests).not.toContain(".obsidian/plugins/off/main.js");
  });

  it("reads the list and all manifests in a single request before priority", async () => {
    const calls = [];
    const manifests = { a: JSON.stringify({ id: "a" }), b: JSON.stringify({ id: "b" }) };
    const origRun = run(manifests, '["a"]');
    const requests = await origRun;
    calls.push(...globalThis.fetch.mock.calls.filter(([url]) => url === "/api/fs/batch-read").map(([, init]) => JSON.parse(init.body).paths));
    expect(calls[0]).toEqual(expect.arrayContaining([listPath, ".obsidian/plugins/a/manifest.json", ".obsidian/plugins/b/manifest.json"]));
    expect(requests.filter(p => p.endsWith("/manifest.json"))).toHaveLength(2);
  });
});

describe("prefetchVaultContent slicing", () => {
  it("keeps WebDAV boot assets and skips 4,000 optional reads in a 5,000-note vault", async () => {
    const listPath = ".obsidian/community-plugins.json";
    const appPath = ".obsidian/app.json";
    const installed = ["EnabledFolder", "DisabledFolder"];
    const names = ["manifest.json", "main.js", "styles.css", "data.json"];
    const bodies = new Map([
      [listPath, '["enabled"]'],
      [appPath, '{"showLineNumber":true}'],
    ]);
    for (const folder of installed) {
      const id = folder === "EnabledFolder" ? "enabled" : "disabled";
      for (const name of names) {
        const body = name === "manifest.json" ? JSON.stringify({ id })
          : name === "main.js" ? "x".repeat(12 * MB) : "{}";
        bodies.set(`.obsidian/plugins/${folder}/${name}`, body);
      }
    }
    const noteBody = "# Note\n".padEnd(4096, "x");
    const entries = Object.fromEntries([
      ...Array.from(bodies, ([path, body]) => [path, { type: "file", size: body.length }]),
      ...Array.from({ length: 5000 }, (_, i) => [`notes/${Math.floor(i / 100)}/${i}.md`, { type: "file", size: noteBody.length }]),
    ]);

    async function measure(remote) {
      const critical = [];
      const background = { calls: 0, files: 0, bytes: 0 };
      globalThis.fetch = vi.fn(async (url, init) => {
        if (url !== "/api/fs/batch-read") {
          const path = new URL(url, "http://test").searchParams.get("path");
          critical.push(path);
          return { ok: true, status: 200, headers: { get: () => "" }, text: async () => bodies.get(path) };
        }
        const request = JSON.parse(init.body);
        const files = Object.fromEntries(request.paths.map(path => [path, bodies.get(path) ?? noteBody]));
        if (request.background) {
          background.calls++;
          background.files += request.paths.length;
          background.bytes += Object.values(files).reduce((total, body) => total + body.length, 0);
        } else {
          critical.push(...request.paths);
        }
        return { ok: true, json: async () => ({ files }) };
      });
      const cache = makeCache();
      const { priority, bulk } = prefetchVaultContent("v", entries, cache, { enabledPluginsOnly: true, remote });
      await priority;
      expect(cache.store.get(".obsidian/plugins/EnabledFolder/main.js")).toBe(bodies.get(".obsidian/plugins/EnabledFolder/main.js"));
      await bulk;
      return { critical: critical.sort(), background };
    }

    vi.spyOn(console, "warn").mockImplementation(() => {});
    const local = await measure(false);
    const remote = await measure(true);
    expect(remote.critical).toEqual([
      listPath, appPath,
      ...names.map(name => `.obsidian/plugins/EnabledFolder/${name}`),
      ".obsidian/plugins/DisabledFolder/manifest.json",
    ].sort());
    expect(remote.critical).toEqual(local.critical);
    expect(local.background).toEqual({ calls: 1000, files: 4000, bytes: 16_384_000 });
    expect(remote.background).toEqual({ calls: 0, files: 0, bytes: 0 });
  });

  it("fetches the priority slice before the bulk slice", async () => {
    const result = prefetchVaultContent("v", tree, makeCache());
    await result.bulk;

    expect(fetchCalls.length).toBe(2);
    const [priorityPaths, bulkPaths] = fetchCalls;

    expect(priorityPaths).toEqual(
      expect.arrayContaining([
        ".obsidian/app.json",
        ".obsidian/community-plugins.json",
        ".obsidian/plugins/big/main.js",
        ".obsidian/plugins/big/manifest.json",
        ".obsidian/plugins/big/styles.css",
      ]),
    );
    expect(priorityPaths).not.toContain("Note.md");

    expect(bulkPaths).toEqual(
      expect.arrayContaining(["Note.md", "plugins/fake/main.js"]),
    );
  });

  it("anchors the plugin predicate to .obsidian, so a bare plugins/ path is bulk", async () => {
    const result = prefetchVaultContent("v", tree, makeCache());
    await result.bulk;

    expect(fetchCalls[0]).not.toContain("plugins/fake/main.js");
    expect(fetchCalls[1]).toContain("plugins/fake/main.js");
  });

  it("promotes plugin data.json into the priority slice", async () => {
    const result = prefetchVaultContent("v", tree, makeCache());
    await result.bulk;

    expect(fetchCalls[0]).toContain(".obsidian/plugins/big/data.json");
    expect(fetchCalls[1]).not.toContain(".obsidian/plugins/big/data.json");
  });

  it("admits core entry files before data.json, so a large data.json cannot crowd out a core file", async () => {
    // A 12 MB cache yields a 9 MB budget; the three 3 MB main.js fill it, leaving no room for the 3 MB data.json.
    const t = {
      ".obsidian/plugins/a/main.js": { type: "file", size: 3 * MB },
      ".obsidian/plugins/b/main.js": { type: "file", size: 3 * MB },
      ".obsidian/plugins/c/main.js": { type: "file", size: 3 * MB },
      ".obsidian/plugins/a/data.json": { type: "file", size: 3 * MB },
    };

    const cache = { ...makeCache(), maxSize: 12 * MB };
    const result = prefetchVaultContent("v", t, cache);
    await result.bulk;

    expect(fetchCalls[0]).toEqual(
      expect.arrayContaining([
        ".obsidian/plugins/a/main.js",
        ".obsidian/plugins/b/main.js",
        ".obsidian/plugins/c/main.js",
      ]),
    );
    expect(fetchCalls[0]).not.toContain(".obsidian/plugins/a/data.json");
  });

  it("caps the priority slice at the cache-derived budget", async () => {
    // A 12 MB cache yields a 9 MB budget; two 4 MB entry files fit, the third is dropped.
    const bigTree = {
      ".obsidian/plugins/a/main.js": { type: "file", size: 4 * MB },
      ".obsidian/plugins/b/main.js": { type: "file", size: 4 * MB },
      ".obsidian/plugins/c/main.js": { type: "file", size: 4 * MB },
    };

    const cache = { ...makeCache(), maxSize: 12 * MB };
    const result = prefetchVaultContent("v", bigTree, cache);
    await result.bulk;

    expect(fetchCalls[0].length).toBe(2);
  });

  it("warms all plugin bundles into priority when the cache budget allows", async () => {
    // Six 3 MB plugin bundles is 18 MB of boot-critical files; the default ~37 MB budget admits them all.
    const t = {};

    for (const p of ["a", "b", "c", "d", "e", "f"]) {
      t[".obsidian/plugins/" + p + "/main.js"] = { type: "file", size: 3 * MB };
    }

    const result = prefetchVaultContent("v", t, makeCache());
    await result.bulk;

    expect(fetchCalls[0].length).toBe(6);
  });

  it("drops a bulk file over the 512KB per-file cap", async () => {
    const result = prefetchVaultContent("v", tree, makeCache());
    await result.bulk;

    expect(fetchCalls.flat()).not.toContain("Big.md");
  });
});

describe("prefetchVaultContent plugin folder handling", () => {
  it("does not prefetch plugin-internal asset files in either slice, but keeps data.json", async () => {
    const t = {
      ".obsidian/plugins/iconize/main.js": { type: "file", size: 100 },
      ".obsidian/plugins/iconize/icons/pack/a.svg": { type: "file", size: 200 },
      ".obsidian/plugins/iconize/icons/pack/b.svg": { type: "file", size: 200 },
      ".obsidian/plugins/iconize/data.json": { type: "file", size: 50 },
      "Note.md": { type: "file", size: 100 },
    };

    const result = prefetchVaultContent("v", t, makeCache());
    await result.bulk;

    const all = fetchCalls.flat();
    expect(all).not.toContain(".obsidian/plugins/iconize/icons/pack/a.svg");
    expect(all).not.toContain(".obsidian/plugins/iconize/icons/pack/b.svg");
    expect(all).toContain(".obsidian/plugins/iconize/data.json");
    expect(all).toContain("Note.md");
  });

  it("does not prefetch a plugin's bundled markdown", async () => {
    const t = {
      ".obsidian/plugins/p/templates/T.md": { type: "file", size: 100 },
      "Real.md": { type: "file", size: 100 },
    };

    const result = prefetchVaultContent("v", t, makeCache());
    await result.bulk;

    const all = fetchCalls.flat();
    expect(all).not.toContain(".obsidian/plugins/p/templates/T.md");
    expect(all).toContain("Real.md");
  });

  it("excludes a nested data.json, admitting only a plugin's top-level data.json", async () => {
    const t = {
      ".obsidian/plugins/foo/data.json": { type: "file", size: 50 },
      ".obsidian/plugins/foo/sub/data.json": { type: "file", size: 50 },
      "Note.md": { type: "file", size: 100 },
    };

    const result = prefetchVaultContent("v", t, makeCache());
    await result.bulk;

    const all = fetchCalls.flat();
    expect(all).toContain(".obsidian/plugins/foo/data.json");
    expect(all).not.toContain(".obsidian/plugins/foo/sub/data.json");
  });

  it("prefetches snippets and themes in the bulk slice", async () => {
    const t = {
      ".obsidian/app.json": { type: "file", size: 100 },
      ".obsidian/snippets/custom.css": { type: "file", size: 100 },
      ".obsidian/themes/MyTheme/theme.css": { type: "file", size: 100 },
    };

    const result = prefetchVaultContent("v", t, makeCache());
    await result.bulk;

    const bulk = fetchCalls[1] || [];
    expect(bulk).toContain(".obsidian/snippets/custom.css");
    expect(bulk).toContain(".obsidian/themes/MyTheme/theme.css");
  });
});

describe("prefetchVaultContent file and byte caps", () => {
  it("caps the number of files prefetched at MAX_FILES and warns once", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const t = {};

    for (let i = 0; i < 5000; i++) {
      t["notes/n" + i + ".md"] = { type: "file", size: 10 };
    }

    const result = prefetchVaultContent("v", t, makeCache());
    await result.bulk;

    expect(fetchCalls.flat().length).toBe(4000);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("4000-file cap"),
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("1000 file(s)"),
    );
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it("shrinks the byte budget when the content cache is small", async () => {
    const t = {};

    // 40 notes of 0.4 MB each (under the 512 KB per-file cap) is 16 MB of candidates.
    for (let i = 0; i < 40; i++) {
      t["n" + i + ".md"] = { type: "file", size: 400 * 1024 };
    }

    // A 16 MB cache yields a 0.75 * 16 = 12 MB budget; 30 of the 40 notes (30 * 400 KB) fit, the 31st would exceed it.
    const cache = { ...makeCache(), maxSize: 16 * MB };
    const result = prefetchVaultContent("v", t, cache);
    await result.bulk;

    expect(fetchCalls.flat().length).toBe(30);
  });

  it("clamps the total budget to the cache size so the prefetch never exceeds it", async () => {
    const t = {};

    // 20 notes of 0.4 MB each is 8 MB of candidates; a 4 MB cache must hold the prefetch within 4 MB.
    for (let i = 0; i < 20; i++) {
      t["n" + i + ".md"] = { type: "file", size: 400 * 1024 };
    }

    // A 4 MB cache: the budget clamps to 4 MB even though the 8 MB floor is higher, so the prefetch cannot self-evict.
    const cache = { ...makeCache(), maxSize: 4 * MB };
    const result = prefetchVaultContent("v", t, cache);
    await result.bulk;

    expect(fetchCalls.flat().length).toBe(10);
    expect(fetchCalls.flat().length * 400 * 1024).toBeLessThanOrEqual(4 * MB);
  });

  it("lets priority claim the whole budget ahead of bulk, leaving a note for on-demand", async () => {
    const t = {
      ".obsidian/plugins/a/main.js": { type: "file", size: 3 * MB },
      ".obsidian/plugins/b/main.js": { type: "file", size: 3 * MB },
      ".obsidian/plugins/c/main.js": { type: "file", size: 3 * MB },
      "Note.md": { type: "file", size: 100 },
    };

    // A 12 MB cache yields a 9 MB budget; the three 3 MB bundles claim all of it, so the note is left for on-demand.
    const cache = { ...makeCache(), maxSize: 12 * MB };
    const result = prefetchVaultContent("v", t, cache);

    await expect(result.bulk).resolves.toBeUndefined();
    const all = fetchCalls.flat();
    expect(all).toContain(".obsidian/plugins/a/main.js");
    expect(all).not.toContain("Note.md");
  });
  it("admits a 12 MB plugin bundle into priority instead of leaving it for on-demand reads", async () => {
    // Real-world case: a 1064-file vault was 85% plugin weight, with one main.js at 11.98 MB.
    // The old 4 MB per-file cap silently excluded it, so every cold boot re-pulled ~12 MB.
    const t = {
      ".obsidian/plugins/Components/main.js": { type: "file", size: 12 * MB },
      ".obsidian/plugins/small/main.js": { type: "file", size: 2 * MB },
      "Note.md": { type: "file", size: 100 },
    };

    const cache = { ...makeCache(), maxSize: 50 * MB };
    const result = prefetchVaultContent("v", t, cache);
    await result.bulk;

    const all = fetchCalls.flat();

    expect(all).toContain(".obsidian/plugins/Components/main.js");
    expect(all).toContain(".obsidian/plugins/small/main.js");
    // Bulk still follows the priority slice, so the small note is admitted too.
    expect(all).toContain("Note.md");
  });

  it("still rejects a plugin bundle above the 16 MB priority cap", async () => {
    const t = {
      ".obsidian/plugins/huge/main.js": { type: "file", size: 20 * MB },
      ".obsidian/plugins/ok/main.js": { type: "file", size: 2 * MB },
    };

    const cache = { ...makeCache(), maxSize: 50 * MB };
    const result = prefetchVaultContent("v", t, cache);
    await result.bulk;

    const all = fetchCalls.flat();

    expect(all).toContain(".obsidian/plugins/ok/main.js");
    expect(all).not.toContain(".obsidian/plugins/huge/main.js");
  });
});
