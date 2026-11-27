import assert from "node:assert/strict";
import { test } from "node:test";
import { readObsidianAccount, saveObsidianAccount, signInToObsidian } from "./obsidian-login.mjs";

const credentials = { email: " test@example.test ", password: " example ", mfa: " 123456 " };

function reply(body, status = 200) {
  return async () => new Response(JSON.stringify(body), { status });
}

test("uses the official sign-in endpoint and saves only the reusable account", async () => {
  const result = await signInToObsidian(credentials, async (url, options) => {
    assert.equal(url, "https://api.obsidian.md/user/signin");
    assert.equal(options.method, "POST");
    assert.deepEqual(JSON.parse(options.body), { email: "test@example.test", password: " example ", mfa: "123456" });
    return reply({ token: "fixture-token", email: "test@example.test", name: "Test", license: "", unknown: "discard" })();
  });
  assert.equal(result.status, "signed-in");
  const entries = new Map([["obsidian-account", '{"key":"existing-business-key","token":"old"}']]);
  const storage = { getItem: key => entries.get(key), setItem: (key, value) => entries.set(key, value) };
  saveObsidianAccount(result.account, storage);
  assert.deepEqual(readObsidianAccount(storage), {
    token: "fixture-token", email: "test@example.test", name: "Test", license: "", key: "existing-business-key",
  });
});

test("recognizes an MFA challenge and an incorrect code", async () => {
  assert.deepEqual(await signInToObsidian(credentials, reply({ error: "2FA code required" })), { status: "needs-code" });
  assert.deepEqual(await signInToObsidian(credentials, reply({ error: "2FA code is incorrect" })), { status: "invalid-code" });
});

test("recognizes wrong credentials and rejects incomplete or failed responses", async () => {
  assert.deepEqual(await signInToObsidian(credentials, reply({ error: "Please double check your email and password" })),
    { status: "invalid-credentials" });
  assert.deepEqual(await signInToObsidian(credentials, reply({ token: "untrusted" }, 502)), { status: "unavailable" });
  assert.deepEqual(await signInToObsidian(credentials, reply({ token: " " })), { status: "unavailable" });
  assert.deepEqual(await signInToObsidian(credentials, async () => { throw new Error("fixture failure"); }), { status: "unavailable" });
  assert.deepEqual(readObsidianAccount({ getItem: () => "broken json" }), {});
});
