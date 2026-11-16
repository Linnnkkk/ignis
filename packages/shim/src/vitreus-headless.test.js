import { describe, it, expect, beforeEach } from "vitest";
import { appendRenderRegistry, headlessPlugins } from "./vitreus-headless.js";

function freshPlugin() {
  return class Plugin {
    registerMarkdownCodeBlockProcessor(lang, fn) { this.blocks = (this.blocks || []).concat(lang); return fn; }
    registerMarkdownPostProcessor(fn) { this.posts = (this.posts || []).concat(fn); return fn; }
    registerExtensions(exts) { this.exts = exts; }
  };
}

function load(id, body) {
  const Plugin = freshPlugin();
  const module = { exports: {} };
  const code = appendRenderRegistry('"use strict";\n' + body);
  new Function("require", "module", "exports", code)((m) => (m === "obsidian" ? { Plugin } : {}), module, module.exports);
  const p = new module.exports(); p.manifest = { id }; p.onload(); return p;
}

describe("render registry", () => {
  beforeEach(() => { globalThis.window = globalThis; delete globalThis.__vtRenderReg; delete globalThis.__vtLearn; });

  it("keeps the plugin's strict mode and records code-block languages", () => {
    const p = load("dv", "module.exports = class extends require('obsidian').Plugin { onload() { this.strict = (function(){ return this === undefined; })(); this.registerMarkdownCodeBlockProcessor('dataview', () => {}); } };");
    expect(p.strict).toBe(true);
    expect(window.__vtRenderReg.blocks.dataview).toEqual(["dv"]);
    expect(appendRenderRegistry(appendRenderRegistry("x"))).toBe(appendRenderRegistry("x"));
  });

  it("learns code-block processors that ran", () => {
    const p = load("tasks", "module.exports = class extends require('obsidian').Plugin { onload() { this.registerMarkdownCodeBlockProcessor('tasks', (src) => 'ran ' + src); } };");
    window.__vtLearn = new Set();
    expect(p.blocks).toEqual(["tasks"]);
    expect(window.__vtRenderReg.blocks.tasks).toEqual(["tasks"]);
    expect([...window.__vtLearn]).toEqual([]);
  });

  it("learns which generic post processors changed the DOM", () => {
    const p = load("inline", "module.exports = class extends require('obsidian').Plugin { onload() { this.registerMarkdownPostProcessor((el) => { if (el.innerHTML.includes('=')) el.innerHTML = 'done'; }); } };");
    const wrapped = p.posts[0];
    window.__vtLearn = new Set();
    wrapped({ innerHTML: "plain" });
    expect([...window.__vtLearn]).toEqual([]);
    wrapped({ innerHTML: "= x" });
    expect([...window.__vtLearn]).toEqual(["inline"]);
    expect(window.__vtRenderReg.post.inline).toBe(1);
  });

  it("records file extensions plugins register", () => {
    load("mind", "module.exports = class extends require('obsidian').Plugin { onload() { this.registerExtensions(['mm','km'], 'mind-view'); } };");
    expect(window.__vtRenderReg.exts).toEqual({ mm: ["mind"], km: ["mind"] });
  });

  it("treats * as headless with all plugins", () => {
    expect(headlessPlugins("?vtHeadless=*")).toBe("*");
  });

  it("parses the headless plugin list", () => {
    expect(headlessPlugins("?vault=a")).toBeNull();
    expect(headlessPlugins("?vtHeadless=")).toEqual([]);
    expect(headlessPlugins("?vtHeadless=templater-obsidian,dataview,bad/id")).toEqual(["templater-obsidian", "dataview"]);
  });
});
