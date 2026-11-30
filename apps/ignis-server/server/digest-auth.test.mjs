import { createRequire } from "node:module";
import crypto from "node:crypto";
import { describe, it, expect, vi, afterEach } from "vitest";

const require = createRequire(import.meta.url);
const { createDigestAuth, setCredentials } = require("./digest-auth.js");

const md5 = (s) => crypto.createHash("md5").update(s).digest("hex");

function call(mw, headers = {}) {
  const res = {
    headers: {},
    set(k, v) { this.headers[k] = v; return this; },
    status(c) { this.code = c; return this; },
    send() { return this; },
  };
  let nexted = false;
  mw({ ip: "192.168.1.5", method: "GET", headers }, res, () => { nexted = true; });
  return { res, nexted };
}

function authHeader(challenge, nc) {
  const nonce = /nonce="([^"]+)"/.exec(challenge)[1];
  const cnonce = "abc";
  const ncs = nc.toString(16).padStart(8, "0");
  const ha1 = md5("u:vitreus-lan:p");
  const ha2 = md5("GET:/x");
  const response = md5(`${ha1}:${nonce}:${ncs}:${cnonce}:auth:${ha2}`);
  return `Digest username="u", realm="vitreus-lan", nonce="${nonce}", uri="/x", qop=auth, nc=${ncs}, cnonce="${cnonce}", response="${response}"`;
}

describe("digest-auth stale nonce", () => {
  afterEach(() => { vi.useRealTimers(); setCredentials(null); });

  it("answers concurrent requests on an expired nonce with stale=true, never a fresh challenge", () => {
    vi.useFakeTimers();
    setCredentials("u", "p");
    const mw = createDigestAuth();

    const first = call(mw);
    const ch = first.res.headers["WWW-Authenticate"];
    expect(call(mw, { authorization: authHeader(ch, 1) }).nexted).toBe(true);

    // Expires only after sitting unused for longer than the idle limit.
    vi.advanceTimersByTime(11 * 60 * 1000);

    const a = call(mw, { authorization: authHeader(ch, 2) });
    const b = call(mw, { authorization: authHeader(ch, 3) });
    expect(a.res.headers["WWW-Authenticate"]).toContain('stale="true"');
    expect(b.res.headers["WWW-Authenticate"]).toContain('stale="true"');

    // Retry with the fresh nonce succeeds.
    const fresh = a.res.headers["WWW-Authenticate"];
    expect(call(mw, { authorization: authHeader(fresh, 1) }).nexted).toBe(true);
  });
});

describe("digest-auth nonce reuse over a slow link", () => {
  afterEach(() => { vi.useRealTimers(); setCredentials(null); });

  function login() {
    setCredentials("u", "p");
    const mw = createDigestAuth();
    const ch = call(mw).res.headers["WWW-Authenticate"];
    return { mw, ch, use: (nc) => call(mw, { authorization: authHeader(ch, nc) }) };
  }

  it("accepts concurrent requests that arrive out of order, once each", () => {
    const { use } = login();
    expect(use(3).nexted).toBe(true);
    expect(use(1).nexted).toBe(true);
    expect(use(2).nexted).toBe(true);
    // A repeated nc is a replay.
    const replay = use(2);
    expect(replay.nexted).toBe(false);
    expect(replay.res.headers["WWW-Authenticate"]).toContain('stale="true"');
    expect(use(4).nexted).toBe(true);
  });

  it("rejects an nc older than the reorder window", () => {
    const { use } = login();
    expect(use(300).nexted).toBe(true);
    expect(use(10).nexted).toBe(false);
    expect(use(299).nexted).toBe(true);
  });

  it("keeps a nonce in use alive past the idle limit, then lets it expire when idle", () => {
    vi.useFakeTimers();
    const { use } = login();
    expect(use(1).nexted).toBe(true);
    vi.advanceTimersByTime(9 * 60 * 1000);
    expect(use(2).nexted).toBe(true);
    vi.advanceTimersByTime(9 * 60 * 1000);
    expect(use(3).nexted).toBe(true);
    vi.advanceTimersByTime(11 * 60 * 1000);
    const idle = use(4);
    expect(idle.nexted).toBe(false);
    expect(idle.res.headers["WWW-Authenticate"]).toContain('stale="true"');
  });

  it("retires a nonce after twelve hours even while in use", () => {
    vi.useFakeTimers();
    const { use } = login();
    let nc = 1;
    for (let minutes = 0; minutes < 12 * 60; minutes += 9) {
      expect(use(nc++).nexted).toBe(true);
      vi.advanceTimersByTime(9 * 60 * 1000);
    }
    vi.advanceTimersByTime(60 * 1000);
    expect(use(nc).res.headers["WWW-Authenticate"]).toContain('stale="true"');
  });
});

describe("digest-auth non-ASCII username", () => {
  afterEach(() => { setCredentials(null); });

  function signWith(user, pass, challenge, nc) {
    const nonce = /nonce="([^"]+)"/.exec(challenge)[1];
    const realm = /realm="([^"]+)"/.exec(challenge)[1];
    const ncs = nc.toString(16).padStart(8, "0");
    const cnonce = "abc";
    const ha1 = md5(`${user}:${realm}:${pass}`);
    const ha2 = md5("GET:/x");
    const response = md5(`${ha1}:${nonce}:${ncs}:${cnonce}:auth:${ha2}`);
    return `Digest username="${user}", realm="${realm}", nonce="${nonce}", uri="/x", qop=auth, nc=${ncs}, cnonce="${cnonce}", response="${response}"`;
  }

  it("accepts a UTF-8 Chinese username the way a browser sends it", () => {
    // Browsers emit the UTF-8 bytes; Node decodes header bytes as latin1, so the
    // server used to see mojibake and reject the login forever (issue: repeated
    // login prompts only for accounts with Chinese names).
    setCredentials("中文用户", "pässwörd");
    const mw = createDigestAuth();
    const challenge = call(mw).res.headers["WWW-Authenticate"];
    const asBrowserSends = Buffer.from("中文用户", "utf8").toString("latin1");

    expect(call(mw, { authorization: signWith(asBrowserSends, "pässwörd", challenge, 1) }).nexted).toBe(true);
  });

  it("still accepts ASCII credentials and rejects a wrong password", () => {
    setCredentials("alice", "secret");
    const mw = createDigestAuth();
    const expected = call(mw).res.headers["WWW-Authenticate"];
    expect(call(mw, { authorization: signWith("alice", "secret", expected, 1) }).nexted).toBe(true);
    expect(call(mw, { authorization: signWith("alice", "wrong", expected, 2) }).nexted).toBe(false);
  });
});
