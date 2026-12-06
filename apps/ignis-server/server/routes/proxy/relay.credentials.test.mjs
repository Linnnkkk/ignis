import { describe, it, expect } from "vitest";
import { createRequire } from "module";

const require = createRequire(import.meta.url);
const { sameOrigin } = require("./relay");

// 跳转时凭据只在同源时保留：协议、主机、端口都相同
const same = (from, to) => sameOrigin(new URL(from), new URL(to));

describe("credentials on a redirect", () => {
  it.each([
    ["a path on the same origin", "https://dav.example.com/a", "https://dav.example.com/b?x=1"],
    ["an explicit default port", "https://example.com/", "https://example.com:443/"],
    ["a host differing only by case", "https://Example.com/", "https://example.com/"],
  ])("keeps them for %s", (_, from, to) => {
    expect(same(from, to)).toBe(true);
  });

  it.each([
    ["another port on the same host", "http://nas.local:5005/dav", "http://nas.local:5006/dav"],
    ["the same host moving to https", "http://nas.local/dav", "https://nas.local/dav"],
    ["a downgrade from https to http", "https://nas.local/dav", "http://nas.local/dav"],
    ["a subdomain", "https://example.com/", "https://api.example.com/"],
    ["a parent domain", "https://i.weread.qq.com/", "https://weread.qq.com/"],
    ["a sibling subdomain", "https://a.example.com/", "https://b.example.com/"],
    ["a lookalike suffix", "https://example.com/", "https://evilexample.com/"],
    ["another IP", "http://192.0.2.5/", "http://192.0.2.6/"],
    ["localhost and its IP", "http://127.0.0.1:8080/", "http://localhost:8080/"],
    ["an unrelated host", "https://api.github.com/x", "https://codeload.s3.amazonaws.com/x.zip"],
  ])("drops them for %s", (_, from, to) => {
    expect(same(from, to)).toBe(false);
  });
});
