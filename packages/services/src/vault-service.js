const API_BASE = "/api/vault";
// The shim and the vault manager each bundle this service.
function listState() {
  return window.__ignisVaultListState ||= { requested: 0, applied: 0 };
}

function reconcileVaultList(list, request, redirectMissing) {
  if (!Array.isArray(list)) throw new Error("Invalid vault list");

  const state = listState();
  if (request < state.applied) return window.__vaultList;
  state.applied = request;
  window.__vaultList = list;

  if (vaultService.remembersVault()) {
    const remembered = localStorage.getItem("last-vault");
    if (remembered && !list.some(vault => vault.id === remembered)) {
      localStorage.removeItem("last-vault");
    }
  }

  const current = vaultService.getCurrentVaultId();
  // Bootstrap has not attached an Obsidian vault to the page until it has config.
  const currentMissing = window.__vaultConfig?.id === current &&
    !list.some(vault => vault.id === current);
  if (currentMissing) {
    window.__currentVaultId = "";
    window.__vaultConfig = null;
  }

  window.dispatchEvent(new Event("ignis:vault-list-changed"));
  if (currentMissing && redirectMissing) {
    const next = list.find(vault => !vault.remote) || list[0];
    vaultService.openVault(next?.id || "");
  }
  return list;
}

async function fetchJson(url, options) {
  const res = await fetch(url, options);

  if (!res.ok) {
    const data = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(data.error || "Request failed");
  }

  return res.json();
}

export const vaultService = {
  getCurrentVaultId() {
    return window.__currentVaultId || "";
  },

  isAdditionalWindow() {
    return new URLSearchParams(window.location?.search).get("vtWindow") === "1";
  },

  remembersVault() {
    return !this.isAdditionalWindow() &&
      !new URLSearchParams(window.location?.search).has("vtHeadless");
  },

  async listVaults({ redirectMissing = true } = {}) {
    const request = ++listState().requested;
    const list = await fetchJson(API_BASE + "/list", { cache: "no-store" });

    return reconcileVaultList(list, request, redirectMissing);
  },

  listVaultsSync({ redirectMissing = true } = {}) {
    const request = ++listState().requested;
    const xhr = new XMLHttpRequest();

    try {
      xhr.open("GET", API_BASE + "/list", false);
      xhr.send();
      if (xhr.status === 200) {
        return reconcileVaultList(JSON.parse(xhr.responseText), request, redirectMissing);
      }
    } catch (err) {
      console.warn("[ignis] Failed to refresh vault list:", err);
    }

    return null;
  },

  async createVault(name) {
    await fetchJson(API_BASE + "/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });

    this.setVaultTrust(name);

    return this.listVaults();
  },

  vaultUrl(id) {
    const params = new URLSearchParams({ vault: id });
    if (this.isAdditionalWindow()) params.set("vtWindow", "1");
    return `/?${params}`;
  },

  createVaultSync(name) {
    const xhr = new XMLHttpRequest();

    xhr.open("POST", API_BASE + "/create", false);
    xhr.setRequestHeader("Content-Type", "application/json");
    xhr.send(JSON.stringify({ name }));

    if (xhr.status === 409) return "Vault already exists";
    if (xhr.status < 200 || xhr.status >= 300) return "Failed to create vault";

    this.listVaultsSync({ redirectMissing: false });
    return true;
  },

  async refreshVault(id) {
    return fetchJson(API_BASE + "/refresh", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ vault: id }),
    });
  },

  async renameVault(id, newName) {
    await fetchJson(API_BASE + "/rename", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ vault: id, name: newName }),
    });

    this._migrateLocalStorage(id, newName);

    if (id === this.getCurrentVaultId()) {
      window.__currentVaultId = newName;

      if (window.__vaultConfig) {
        window.__vaultConfig.id = newName;
      }

      history.replaceState(
        history.state,
        "",
        this.vaultUrl(newName),
      );
    }

    return this.listVaults();
  },

  async deleteVault(id) {
    await fetchJson(API_BASE + "/remove?vault=" + encodeURIComponent(id), {
      method: "DELETE",
    });

    const wasCurrentVault = id === this.getCurrentVaultId();

    await this.listVaults({ redirectMissing: false });

    return { wasCurrentVault };
  },

  openVault(id) {
    if (this.remembersVault()) {
      if (id) localStorage.setItem("last-vault", id);
      else localStorage.removeItem("last-vault");
    }

    const target = this.isAdditionalWindow() ? window : window.parent || window;
    target.location.href = this.vaultUrl(id);
  },

  setVaultTrust(vaultId, trusted = true) {
    localStorage.setItem("enable-plugin-" + vaultId, String(trusted));
  },

  _migrateLocalStorage(oldId, newId) {
    const pluginKey = "enable-plugin-";

    const oldVal = localStorage.getItem(pluginKey + oldId);

    if (oldVal !== null) {
      localStorage.setItem(pluginKey + newId, oldVal);
      localStorage.removeItem(pluginKey + oldId);
    }

    if (this.remembersVault() && localStorage.getItem("last-vault") === oldId) {
      localStorage.setItem("last-vault", newId);
    }
  },
};
