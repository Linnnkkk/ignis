// Populates the vault switcher in Obsidian's mobile drawer with Ignis vaults.

import { vaultService } from "@ignis/services";

export function installMobileVaultSwitcher(app) {
  const workspace = app.workspace;
  workspace.onLayoutReady(() => {
    const select = document.querySelector(
      ".workspace-drawer-header-switcher select",
    );
    const refresh = () => vaultService.listVaults().catch(err => {
      console.warn("[ignis] Failed to refresh vault list:", err);
    });

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") refresh();
    });
    window.addEventListener("pageshow", event => {
      if (event.persisted) refresh();
    });

    // The desktop UI uses the IPC vault list instead of the drawer.
    if (!select || select.dataset.ignisVaults) return;
    select.dataset.ignisVaults = "true";

    window.addEventListener("ignis:vault-list-changed", () => populate(select));
    populate(select);
    intercept(select);

    const container = workspace.containerEl;
    const isOpen = () => container.classList.contains("is-left-sidedock-open");
    let wasOpen = isOpen();
    new MutationObserver(() => {
      const open = isOpen();
      if (open && !wasOpen) refresh();
      wasOpen = open;
    }).observe(container, { attributes: true, attributeFilter: ["class"] });

    if (wasOpen || !window.__vaultList) refresh();
  });
}

// Obsidian fills the list via the iOS/Android adapters only, so a desktop build leaves it empty.
function populate(select) {
  const current = vaultService.getCurrentVaultId();
  const manageOption = select.querySelector('option[value="manage-vaults"]:not([data-ignis-vault])');

  for (const option of select.querySelectorAll("option[data-ignis-vault]")) {
    option.remove();
  }
  for (const v of window.__vaultList || []) {
    const option = document.createElement("option");
    option.dataset.ignisVault = "true";
    option.value = v.id;
    option.textContent = `${v.name || v.id}${v.remote ? " · WebDAV" : ""}`;
    select.insertBefore(option, manageOption);
    if (v.id === current) {
      option.selected = true;
      const header = select.parentElement.querySelector(".workspace-drawer-header-name-text");
      if (header) header.textContent = v.name || v.id;
    }
  }
}

// intercept vault switch to open vault via Ignis intead.
function intercept(select) {
  const label = select.closest("label") || select.parentElement;

  label.addEventListener(
    "change",
    (e) => {
      const option = select.selectedOptions[0];
      if (option?.value === "manage-vaults" && !option.dataset.ignisVault) {
        // Let Obsidian open the vault manager, then re-arm this option.
        setTimeout(() => {
          select.value = vaultService.getCurrentVaultId();
        }, 0);
        return;
      }

      e.stopPropagation();

      if (option?.dataset.ignisVault && option.value !== vaultService.getCurrentVaultId()) {
        vaultService.openVault(option.value);
      }
    },
    true,
  );
}
