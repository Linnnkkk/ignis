<script>
  import { onMount, tick } from "svelte";
  import {
    Vault,
    Folder,
    Plus,
    SquarePlus,
    PenLine,
    Trash2,
    Check,
    LogIn,
  } from "lucide-svelte";
  import Modal from "../components/layout/Modal.svelte";
  import PromptDialog from "../components/layout/PromptDialog.svelte";
  import ConfirmDialog from "../components/layout/ConfirmDialog.svelte";
  import MessageDialog from "../components/layout/MessageDialog.svelte";
  import SearchInput from "../components/input/SearchInput.svelte";
  import Button from "../components/input/Button.svelte";
  import ListItem from "../components/display/ListItem.svelte";
  import PopoverMenu from "../components/menu/PopoverMenu.svelte";

  import { readObsidianAccount, saveObsidianAccount, signInToObsidian } from "./obsidian-login.mjs";

  export let vaultService;

  let vaults = [];
  let searchQuery = "";
  let openMenuId = null;
  let modalRef;

  let activeDialog = null;
  let targetVault = null;
  let dialogValue = "";
  let errorMessage = "";
  let pendingReload = false;
  let version = "";

  const menuItems = [
    { id: "rename", label: "Rename" },
    { id: "delete", label: "Delete", danger: true },
  ];

  let currentVaultId = vaultService.getCurrentVaultId();
  const canSignIn = window.location.origin === "http://127.0.0.1:6791" && !currentVaultId;
  let account = canSignIn ? readObsidianAccount() : {};
  let signingIn = false;
  let loginGeneration = 0;
  let loginBusy = false;
  let loginError = "";
  let needsCode = false;
  let email = "";
  let password = "";
  let mfa = "";
  let loginTrigger;
  let emailInput;
  let mfaInput;

  async function showSignIn() {
    signingIn = true;
    await tick();
    emailInput?.focus();
  }

  function closeSignIn() {
    loginGeneration += 1;
    signingIn = false;
    loginBusy = false;
    loginError = "";
    needsCode = false;
    password = "";
    mfa = "";
  }

  async function returnToVaults() {
    closeSignIn();
    await tick();
    loginTrigger?.focus();
  }

  async function submitSignIn() {
    if (loginBusy || !email.trim() || !password || (needsCode && !mfa.trim())) return;
    loginBusy = true;
    loginError = "";
    const generation = ++loginGeneration;
    const result = await signInToObsidian({ email, password, mfa });
    if (generation !== loginGeneration) return;
    loginBusy = false;
    if (result.status === "signed-in") {
      try {
        saveObsidianAccount(result.account);
      } catch {
        loginError = "无法保存登录状态，请重试。";
        return;
      }
      account = result.account;
      closeSignIn();
    } else if (result.status === "needs-code" || result.status === "invalid-code") {
      needsCode = true;
      mfa = "";
      loginError = result.status === "invalid-code" ? "验证码不正确，请重试。" : "";
      await tick();
      mfaInput?.focus();
    } else if (result.status === "invalid-credentials") {
      loginError = "邮箱或密码不正确，请检查后重试。";
      needsCode = false;
      mfa = "";
    } else {
      loginError = "暂时无法连接 Obsidian，请稍后重试。";
    }
  }

  $: deleteMessage = targetVault
    ? 'Are you sure you want to delete "' + targetVault.name + '"?'
    : "";
  $: filteredVaults = searchQuery
    ? vaults.filter((v) =>
        v.name.toLowerCase().includes(searchQuery.toLowerCase()),
      )
    : vaults;

  async function fetchVersion() {
    try {
      const res = await fetch("/api/version");
      const data = await res.json();
      version = data.version;
    } catch (e) {
      console.warn("[VaultManager] Failed to fetch version:", e);
    }
  }

  async function refreshVaults() {
    try {
      vaults = await vaultService.listVaults();
    } catch {
      vaults = [];
    }
  }

  function openVault(vault) {
    if (vault.id === currentVaultId) {
      modalRef.dismiss();
      return;
    }
    vaultService.openVault(vault.id);
  }

  function toggleMenu(vaultId) {
    if (openMenuId === vaultId) {
      openMenuId = null;
    } else {
      openMenuId = vaultId;
    }
  }

  function onMenuSelect(vault, item) {
    openMenuId = null;
    if (item.id === "rename") {
      showRenameDialog(vault);
    } else if (item.id === "delete") {
      showDeleteDialog(vault);
    }
  }

  function showCreateDialog() {
    dialogValue = "";
    activeDialog = "create";
  }

  function showRenameDialog(vault) {
    targetVault = vault;
    dialogValue = vault.name;
    activeDialog = "rename";
  }

  function showDeleteDialog(vault) {
    targetVault = vault;
    activeDialog = "delete";
  }

  function closeDialog() {
    activeDialog = null;
    targetVault = null;
    dialogValue = "";
  }

  async function onCreateConfirm(e) {
    const name = e.detail.trim();

    if (!name) {
      return;
    }

    try {
      vaults = await vaultService.createVault(name);
      closeDialog();
    } catch (err) {
      errorMessage = "Failed to create vault: " + err.message;
      activeDialog = "error";
    }
  }

  async function onRenameConfirm(e) {
    const trimmed = e.detail.trim();

    if (!trimmed || trimmed === targetVault.name) {
      closeDialog();
      return;
    }

    const wasCurrentVault = targetVault.id === currentVaultId;

    try {
      vaults = await vaultService.renameVault(targetVault.id, trimmed);
      closeDialog();

      if (wasCurrentVault) {
        currentVaultId = vaultService.getCurrentVaultId();
        pendingReload = true;
      }
    } catch (err) {
      errorMessage = "Failed to rename vault: " + err.message;
      activeDialog = "error";
    }
  }

  async function onDeleteConfirm() {
    try {
      const { wasCurrentVault } = await vaultService.deleteVault(
        targetVault.id,
      );

      closeDialog();

      vaults = await vaultService.listVaults();

      if (wasCurrentVault) {
        vaultService.openVault("");
      }
    } catch (err) {
      errorMessage = "Failed to delete vault: " + err.message;
      activeDialog = "error";
    }
  }

  function onModalClose() {
    closeSignIn();
    if (pendingReload) {
      window.location.reload();
    }
  }

  function onEscape() {
    if (signingIn) {
      returnToVaults();
    } else if (openMenuId) {
      openMenuId = null;
    } else {
      modalRef.dismiss();
    }
  }

  onMount(() => {
    refreshVaults();
    fetchVersion();
    return closeSignIn;
  });
</script>

<Modal
  title="Vault Manager"
  width="600px"
  bind:this={modalRef}
  on:escape={onEscape}
  on:close={onModalClose}
  closeOnOverlayClick={false}
>
  <svelte:fragment slot="icon">
    <Vault size="1.25rem" />
  </svelte:fragment>

  <div class="section-header">
    <h3>{signingIn ? "登录 Obsidian 账号" : "Vaults"}</h3>
    {#if !signingIn}
    <div class="search-wrapper">
      <SearchInput
        value={searchQuery}
        on:input={(e) => {
          searchQuery = e.detail;
        }}
      />
    </div>
    {/if}
  </div>

  <div class="section-body">
    <div class="vault-list">
      {#if signingIn}
        <form class="account-form" on:submit|preventDefault={submitSignIn}>
          {#if needsCode}
            <p>请输入验证器中的两步验证码。</p>
            <label>验证码
              <input type="text" inputmode="numeric" autocomplete="one-time-code" required
                bind:this={mfaInput} bind:value={mfa} disabled={loginBusy} />
            </label>
          {:else}
            <label>邮箱
              <input type="email" autocomplete="username" required bind:this={emailInput}
                bind:value={email} disabled={loginBusy} />
            </label>
            <label>密码
              <input type="password" autocomplete="current-password" required bind:value={password} disabled={loginBusy} />
            </label>
          {/if}
          {#if loginError}<p role="alert" class="account-error">{loginError}</p>{/if}
          <div class="account-actions">
            <button type="button" on:click={returnToVaults}>返回选库</button>
            <button type="submit" class="mod-cta" disabled={loginBusy}>{loginBusy ? "正在登录…" : "登录"}</button>
          </div>
        </form>
      {:else if vaults.length === 0}
        <div class="empty">No vaults yet. Create one below.</div>
      {:else if filteredVaults.length === 0}
        <div class="empty">No vaults match your search.</div>
      {:else}
        {#each filteredVaults as vault (vault.id)}
          <ListItem
            primary={vault.name}
            secondary={vault.remote ? "WebDAV远程库 · 请在 Vitreus 配置中管理" : vault.path}
            active={vault.id === currentVaultId}
            on:click={() => openVault(vault)}
          >
            <svelte:fragment slot="icon">
              <Folder size="1.5rem" />
            </svelte:fragment>
            <svelte:fragment slot="default">
              <span class="vault-name">
                {vault.name}
                {#if vault.remote}
                  <span class="remote-label">WebDAV</span>
                {/if}
                {#if vault.id === currentVaultId}
                  <span class="active-label">(active)</span>
                  <span class="active-check">&#10003;</span>
                {/if}
              </span>
              <span class="vault-path">
                {vault.remote ? "WebDAV远程库 · 请在 Vitreus 配置中管理" : vault.path}
              </span>
            </svelte:fragment>
            <svelte:fragment slot="action">
              {#if !vault.remote}
                <PopoverMenu
                  open={openMenuId === vault.id}
                  items={menuItems}
                  on:toggle={() => toggleMenu(vault.id)}
                  on:select={(e) => onMenuSelect(vault, e.detail)}
                />
              {/if}
            </svelte:fragment>
          </ListItem>
        {/each}
      {/if}
    </div>
  </div>

  <svelte:fragment slot="footer">
    <div class="footer-left">
      {#if version}
        <span class="version-info">Ignis v{version}</span>
      {/if}
    </div>
    <div class="footer-right">
      {#if canSignIn && account.token}
        <span class="account-status" role="status" title={account.email || account.name || ""}>已登录 Obsidian</span>
      {:else if canSignIn && !signingIn}
        <button type="button" class="account-entry" bind:this={loginTrigger} on:click={showSignIn}>
          <LogIn size="1rem" /> 登录 Obsidian 账号
        </button>
      {/if}
      {#if !signingIn}
      <Button variant="ghost" on:click={showCreateDialog}>
        <svelte:fragment slot="icon">
          <Plus size="1rem" />
        </svelte:fragment>
        Create New Vault
      </Button>
      {/if}
    </div>
  </svelte:fragment>
</Modal>

{#if activeDialog === "create"}
  <PromptDialog
    title="Create Vault"
    label="Vault Name:"
    placeholder="My New Vault"
    confirmText="Create Vault"
    bind:value={dialogValue}
    on:confirm={onCreateConfirm}
    on:cancel={closeDialog}
  >
    <svelte:fragment slot="icon">
      <SquarePlus size="1.25rem" />
    </svelte:fragment>
    <svelte:fragment slot="confirmIcon">
      <Plus size="0.875rem" />
    </svelte:fragment>
  </PromptDialog>
{/if}

{#if activeDialog === "rename"}
  <PromptDialog
    title="Rename Item"
    label="New Name:"
    confirmText="Save"
    bind:value={dialogValue}
    on:confirm={onRenameConfirm}
    on:cancel={closeDialog}
  >
    <svelte:fragment slot="icon">
      <PenLine size="1.25rem" />
    </svelte:fragment>
    <svelte:fragment slot="confirmIcon">
      <Check size="0.875rem" />
    </svelte:fragment>
  </PromptDialog>
{/if}

{#if activeDialog === "delete" && targetVault}
  <ConfirmDialog
    title="Delete Confirmation"
    message={deleteMessage}
    description="This action cannot be undone. All notes and linked files within this vault will be permanently removed from your system."
    confirmText="Confirm Delete"
    confirmVariant="danger"
    on:confirm={onDeleteConfirm}
    on:cancel={closeDialog}
  >
    <svelte:fragment slot="icon">
      <Trash2 size="1.25rem" />
    </svelte:fragment>
    <svelte:fragment slot="confirmIcon">
      <Check size="0.875rem" />
    </svelte:fragment>
  </ConfirmDialog>
{/if}

{#if activeDialog === "error"}
  <MessageDialog
    title="Error"
    message={errorMessage}
    on:confirm={() => {
      activeDialog = null;
      errorMessage = "";
    }}
  />
{/if}

<style>
  .account-form {
    display: grid;
    gap: 0.8rem;
    width: min(100%, 24rem);
    margin: 0 auto;
    padding: 0.75rem 0.5rem;
  }

  .account-form label {
    display: grid;
    gap: 0.3rem;
  }

  .account-form input { width: 100%; }
  .account-form p { margin: 0; }
  .account-error { color: var(--text-error); }
  .account-actions { display: flex; justify-content: flex-end; gap: 0.5rem; }
  .account-entry { display: inline-flex; align-items: center; gap: 0.4rem; }
  .account-status { color: var(--text-muted); font-size: 0.875rem; }

  .section-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0.5rem 2rem 0rem 1.5rem;
    flex-shrink: 0;
  }

  .section-header h3 {
    margin: 0;
    font-size: 1.25rem;
    font-weight: 700;
    color: var(--text-normal);
  }

  .search-wrapper {
    width: 11rem;
  }

  .section-body {
    flex: 1;
    display: flex;
    flex-direction: column;
    padding: 1rem 1.1rem 0rem 1rem;
  }

  .vault-list {
    flex: 1;
    overflow-y: auto;
    scrollbar-gutter: stable;
    min-height: 300px;
    max-height: 300px;
    padding: 0rem 0 1rem 0;
    display: flex;
    flex-direction: column;
    gap: 0.375rem;
    border-bottom: 1px solid var(--background-modifier-border);
  }

  .empty {
    color: var(--text-muted);
    padding: 2rem 1rem;
    text-align: center;
    font-size: 0.875rem;
  }

  .vault-name {
    font-weight: 600;
    font-size: 1rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .remote-label {
    display: inline-block;
    margin-left: 0.375rem;
    padding: 0.0625rem 0.375rem;
    border: 1px solid var(--background-modifier-border);
    border-radius: 0.25rem;
    background: var(--background-secondary);
    color: var(--text-accent);
    font-size: 0.6875rem;
    font-weight: 500;
    vertical-align: middle;
  }

  .active-label {
    color: var(--interactive-accent);
    font-weight: 400;
    font-size: 0.875rem;
    margin-left: 0.375rem;
  }

  .active-check {
    color: var(--interactive-accent);
    font-size: 0.875rem;
    margin-left: 0.125rem;
  }

  .vault-path {
    font-size: 0.8125rem;
    color: var(--text-muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .footer-left {
    display: flex;
    align-items: center;
  }

  .footer-right {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: flex-end;
    gap: 0.5rem;
  }

  .version-info {
    font-size: 0.75rem;
    color: var(--text-muted);
    user-select: none;
  }
</style>
