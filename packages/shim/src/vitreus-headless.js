// Vitreus 隐藏实例与渲染登记（vitreus fork）。
//
// 1) 渲染登记（所有实例）：在每个插件 main.js 末尾追加一段代码，记录插件注册的
//    代码块处理器（语言 → 插件）与通用后处理器。追加在末尾而不是开头：开头插入语句会让
//    插件自己的 "use strict" 失效。main.js 求值完、onload 之前这段代码已经执行，
//    所以插件在 onload 里的注册都能记到。
//    也记录插件注册的文件后缀（registerExtensions：后缀 → 插件），别的格式的文件靠它找到对应插件。
//    window.__vtLearn 为 Set 时（渲染卡片快照期间），被调用的代码块处理器、在同步执行期间
//    真改动了 DOM 的通用后处理器所属插件会被加进去（含嵌入笔记），即「渲染这篇笔记需要的插件」。
//    异步处理器等 Promise 完成时别的插件可能已改过同一元素，无法归属，只看同步部分。
// 2) 隐藏实例（URL 带 vtHeadless=插件1,插件2）：Vitreus 在速记/配置浮层里起的不可见 Obsidian。
//    只加载指定的社区插件；请求带 X-Vitreus-Headless 头，服务端据此丢弃对 .obsidian/ 的写入，
//    避免和主 App、其他设备的配置互相覆盖。
import { registerReadTransform } from "./fs/transforms.js";

const PLUGIN_MAIN = /(?:^|\/)\.obsidian\/plugins\/[^/]+\/main\.js$/;
const COMMUNITY_PLUGINS = /(?:^|\/)\.obsidian\/community-plugins\.json$/;
export const HEADLESS_HEADER = "X-Vitreus-Headless";
const MARKER = "/* vitreus-render-registry */";

export const RENDER_REGISTRY_SUFFIX = "\n;" + MARKER + "(function(){try{" +
  "var O=require(\"obsidian\"),P=O&&O.Plugin&&O.Plugin.prototype;if(!P||P.__vtRenderReg)return;" +
  "var reg=window.__vtRenderReg=window.__vtRenderReg||{blocks:{},post:{},exts:{}};" +
  "var cb=P.registerMarkdownCodeBlockProcessor,pp=P.registerMarkdownPostProcessor,rx=P.registerExtensions;" +
  "P.registerExtensions=function(exts,type){var id=this.manifest&&this.manifest.id;" +
  "if(id&&Array.isArray(exts)){exts.forEach(function(x){var l=reg.exts[x]=reg.exts[x]||[];if(l.indexOf(id)<0)l.push(id);});}" +
  "return rx.apply(this,arguments);};" +
  // 插件直接调 app.viewRegistry.registerExtensions 时，从调用栈（插件代码的 sourceURL 是 plugin:<id>）认出是谁
  "var VR=window.app&&window.app.viewRegistry;if(VR&&!VR.__vtHooked&&typeof VR.registerExtensions===\"function\"){" +
  "var vx=VR.registerExtensions;Object.defineProperty(VR,\"__vtHooked\",{value:true});" +
  "VR.registerExtensions=function(exts){try{var st=String(new Error().stack||\"\").split(\"\\n\").slice(2).join(\"\\n\");" +
  "var m=/plugin:([A-Za-z0-9._-]+):/.exec(st);" +
  "if(m&&Array.isArray(exts)){exts.forEach(function(x){var l=reg.exts[x]=reg.exts[x]||[];if(l.indexOf(m[1])<0)l.push(m[1]);});}}catch(e){}" +
  "return vx.apply(this,arguments);};}" +
  "Object.defineProperty(P,\"__vtRenderReg\",{value:true});" +
  "P.registerMarkdownCodeBlockProcessor=function(lang,handler,order){var id=this.manifest&&this.manifest.id;" +
  "if(!id||typeof handler!==\"function\")return cb.apply(this,arguments);" +
  "var l=reg.blocks[lang]=reg.blocks[lang]||[];if(l.indexOf(id)<0)l.push(id);" +
  "var h=function(){var L=window.__vtLearn;if(L)L.add(id);return handler.apply(this,arguments);};" +
  "return cb.call(this,lang,h,order);};" +
  "P.registerMarkdownPostProcessor=function(fn,order){var id=this.manifest&&this.manifest.id;" +
  "if(!id||typeof fn!==\"function\")return pp.apply(this,arguments);reg.post[id]=(reg.post[id]||0)+1;" +
  "var w=function(el){var L=window.__vtLearn;if(!L||!el)return fn.apply(this,arguments);" +
  "var before=el.innerHTML,chk=function(){if(el.innerHTML!==before)L.add(id);};" +
  "var r=fn.apply(this,arguments);" +
  "chk();return r;};" +
  "for(var k in fn){w[k]=fn[k];}return pp.call(this,w,order);};" +
  "}catch(e){console.log(\"[vt] render-registry \"+e);}})();\n";

export function appendRenderRegistry(text) {
  if (text.indexOf(MARKER) >= 0) return text;
  return text + RENDER_REGISTRY_SUFFIX;
}

// null = 普通实例；数组 = 隐藏实例要加载的插件 id（可为空）；"*" = 隐藏实例但照常加载全部启用的插件
export function headlessPlugins(search) {
  const raw = new URLSearchParams(search || "").get("vtHeadless");
  if (raw === null) return null;
  if (raw.trim() === "*") return "*";
  return raw.split(",").map((s) => s.trim()).filter((s) => /^[A-Za-z0-9._-]+$/.test(s));
}

let headless = null;

export function isHeadless() {
  return headless !== null;
}

function textTransform(fn) {
  return (data) => {
    const text = typeof data === "string" ? data : new TextDecoder().decode(data);
    const out = fn(text);
    return typeof data === "string" ? out : new TextEncoder().encode(out);
  };
}

export function initVitreusHeadless(search = typeof location !== "undefined" ? location.search : "") {
  registerReadTransform((path) => PLUGIN_MAIN.test(path), textTransform(appendRenderRegistry));
  headless = headlessPlugins(search);
  if (headless === null) return;
  const ids = headless;
  window.__vtHeadless = ids;
  if (ids === "*") return;
  registerReadTransform((path) => COMMUNITY_PLUGINS.test(path), textTransform(() => JSON.stringify(ids)));
}
