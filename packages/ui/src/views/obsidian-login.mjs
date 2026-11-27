const ACCOUNT_KEY = "obsidian-account";
const SIGNIN_URL = "https://api.obsidian.md/user/signin";

export function readObsidianAccount(storage = localStorage) {
  try {
    const account = JSON.parse(storage.getItem(ACCOUNT_KEY));
    return account && typeof account === "object" ? account : {};
  } catch {
    return {};
  }
}

export async function signInToObsidian({ email, password, mfa }, request = window.fetch.bind(window)) {
  let response;
  let account;
  try {
    response = await request(SIGNIN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: email.trim(), password, mfa: mfa.trim() }),
    });
    account = await response.json();
  } catch {
    return { status: "unavailable" };
  }

  if (response.ok && typeof account?.token === "string" && account.token.trim() !== "") {
    return {
      status: "signed-in",
      account: {
        token: account.token,
        email: typeof account.email === "string" && account.email ? account.email : email.trim(),
        name: typeof account.name === "string" ? account.name : "",
        license: typeof account.license === "string" ? account.license : "",
      },
    };
  }

  const error = typeof account?.error === "string" ? account.error.toLowerCase() : "";
  if (error.includes("2fa code")) {
    return { status: error.includes("incorrect") ? "invalid-code" : "needs-code" };
  }
  if (response.status === 401 || error.includes("double check your email and password")) {
    return { status: "invalid-credentials" };
  }
  return { status: "unavailable" };
}

export function saveObsidianAccount(account, storage = localStorage) {
  const { key } = readObsidianAccount(storage);
  storage.setItem(ACCOUNT_KEY, JSON.stringify({ ...account, key }));
}
