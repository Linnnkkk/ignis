import { it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const sourcePath = path.join(import.meta.dirname, "index-html.js");
const source = fs.readFileSync(sourcePath, "utf8");
const root = path.resolve(import.meta.dirname, "../../../..");

for (const dirname of [import.meta.dirname, path.dirname(import.meta.dirname)]) {
  it(`content versions use deployed assets with dirname ${path.basename(dirname)}`, () => {
    const template = '__IGNIS_UI_SRC__ __SHIM_LOADER_SRC__ __OBSIDIAN_TERMS__ __APP_CSS_SRC__ __OBSIDIAN_SCRIPTS__';
    const context = {
      __dirname: dirname,
      module: { exports: {} },
      require(id) {
        if (id === "../config") return { obsidianAssetsPath: "/test-obsidian", obsidianVersion: "1.14.4" };
        if (id === "../version") return { getVersion: () => "0.8.18-mod.4" };
        if (id === "./obsidian-terms") return { getObsidianTerms: () => ({}) };
        if (id === "./cache-headers") return require("./cache-headers.js");
        if (id === "fs") return {
          ...fs,
          readFileSync(p, ...args) {
            if (p === "/test-obsidian/index.html") return '<script src="app.js"></script>';
            if (p.endsWith("/assets/index.html")) return template;
            return fs.readFileSync(p, ...args);
          },
        };
        return require(id);
      },
    };
    vm.runInNewContext(source, context);
    const html = context.module.exports.buildIndexHtml();
    const { contentVersionedSrc } = require("./cache-headers.js");
    expect(html).toContain(contentVersionedSrc("shim-loader.js", "0.8.18-mod.4", path.join(root, "packages/shim/dist/shim-loader.js")));
    expect(html).toContain(contentVersionedSrc("ignis-ui.js", "0.8.18-mod.4", path.join(root, "packages/ui/dist/ignis-ui.js")));
    expect(html).toContain("app.js?v=1.14.4");
    expect(context.module.exports.buildIndexHtml()).toBe(html);
  });
}
