import { describe, it, expect } from "vitest";
import { createRequire } from "module";

const require = createRequire(import.meta.url);
const { keepsCredentials } = require("./relay");

const keeps = (from, to) => keepsCredentials(new URL(from), new URL(to));

describe("credentials on a redirect", () => {
  it.each([
    ["the same host on another port", "http://nas.local:5005/dav", "http://nas.local:5006/dav"],
    ["the same host moving to https", "http://nas.local:5005/dav", "https://nas.local:5006/dav"],
    ["the same IP on another port", "http://192.0.2.5:5005/", "http://192.0.2.5:5006/"],
    ["the same IPv6 host", "http://[2001:db8::1]:80/", "https://[2001:db8::1]:443/"],
    ["a subdomain to its parent", "https://i.weread.qq.com/api", "https://weread.qq.com/api"],
    ["a parent to its subdomain", "https://example.com/login", "https://api.example.com/v1"],
    ["a host differing only by case or a trailing dot", "https://Example.com/", "https://example.com./"],
  ])("keeps them for %s", (_, from, to) => {
    expect(keeps(from, to)).toBe(true);
  });

  it.each([
    ["an unrelated host", "https://dav.example.com/", "https://cdn.other.net/file"],
    ["a sibling subdomain", "https://a.example.com/", "https://b.example.com/"],
    ["a lookalike suffix", "https://example.com/", "https://evilexample.com/"],
    ["a single-label parent", "https://example.com/", "https://com/"],
    ["a different IP", "http://192.0.2.5/", "http://192.0.2.6/"],
    ["an IP whose tail matches", "http://1.2.3.4/", "http://3.4/"],
    ["localhost and its IP", "http://127.0.0.1:8080/", "http://localhost:8080/"],
    ["a downgrade from https to http", "https://nas.local/dav", "http://nas.local/dav"],
    ["S3 presigned storage behind an API", "https://api.github.com/repos/x/zipball", "https://codeload.s3.amazonaws.com/x.zip"],
  ])("drops them for %s", (_, from, to) => {
    expect(keeps(from, to)).toBe(false);
  });
});
