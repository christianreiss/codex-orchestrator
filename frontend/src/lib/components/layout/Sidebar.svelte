<script lang="ts">
  /**
   * The one sidebar from md up, for the console and for Iris Chat. It lies on the canvas; the page lies on the
   * panel beside it. The frame stays while the operator switches: the name, the switch, and at the foot what is
   * true for the whole console (ShellStatus) and the person signed in. Between them stands what the mode is
   * about: the console's destinations (ConsoleNav), or the list the chat registers (`shellLayout.side`).
   *
   * Collapsed (by the operator, and always below lg) it is a rail of icons with tooltips. Icons keep
   * their place while it folds: every row starts with the same 36 px icon cell. On a phone the console has its
   * tab bar instead (MobileNav), and the chat's list fills the window when it is open.
   */
  import { fade } from "svelte/transition";
  import { goto } from "$app/navigation";
  import { page } from "$app/state";
  import { resolve } from "$app/paths";
  import { base } from "#lib/utils/base-path.ts";
  import { isActive, navItem } from "#lib/nav.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { motionMs } from "#lib/utils/motion.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { signOut } from "#lib/auth/sign-out.ts";
  import * as Tooltip from "#lib/components/ui/tooltip/index.ts";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.ts";
  import BrandMark from "#lib/components/brand/BrandMark.svelte";
  import Keyboard from "@lucide/svelte/icons/keyboard";
  import LogOut from "@lucide/svelte/icons/log-out";
  import PanelLeft from "@lucide/svelte/icons/panel-left";
  import X from "@lucide/svelte/icons/x";
  import { ACCOUNT_LINKS } from "./account-links";
  import ChattyLauncher from "./ChattyLauncher.svelte";
  import ConsoleNav from "./ConsoleNav.svelte";
  import { MODE_START, modeOf } from "./mode-places.ts";
  import ModeSwitch from "./ModeSwitch.svelte";
  import ShellStatus from "./ShellStatus.svelte";
  import ThemeMenu from "./ThemeMenu.svelte";
  import { shellLayout } from "./shell.svelte";
  import { PRODUCT_NAME } from "#lib/product.ts";

  const path = $derived(page.url.pathname.replace(base, "") || "/");
  const mode = $derived(modeOf(path));
  const auth = $derived($authStore);
  const rail = $derived(shellLayout.rail);
  const side = $derived(mode === "chat" ? shellLayout.side : null);
  const full = $derived(!!side?.full);
  const manual = navItem("manual");
  const account = navItem("account");

  const displayName = $derived(auth.user ? (auth.user.name ?? auth.user.username ?? "?") : "");
  const initials = $derived(displayName.split(/\s+/).filter(Boolean).slice(0, 2).map((word) => word[0]!).join("").toUpperCase() || "?");

  function openShortcuts(): void {
    // After the menu has closed and returned focus, so the dialog keeps it.
    setTimeout(() => window.dispatchEvent(new CustomEvent("codex:open-shortcuts")), 0);
  }

  const iconButton = "grid shrink-0 place-items-center rounded-md text-muted-foreground outline-hidden transition-colors hover:bg-foreground/5 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring";
</script>

<Tooltip.Provider delayDuration={200}>
  <!-- On a phone the chat's list alone is the page: its landmark is then the main one. -->
  <svelte:element
    this={full ? "main" : "aside"}
    id={full ? "main-content" : undefined}
    tabindex={full ? -1 : undefined}
    aria-label={mode === "chat" ? "Iris Chat" : "Fleet workspace"}
    data-rail={rail}
    inert={side?.covered}
    class={cn("sidebar-surface h-full shrink-0 flex-col overflow-hidden outline-hidden transition-[width] duration-200 ease-operator md:flex", full ? "flex w-full pt-[env(safe-area-inset-top)]" : `hidden ${shellLayout.width}`)}
  >
    <div class="flex h-14 shrink-0 items-center px-3">
      {#if full}
        <span class="grid h-9 w-9 shrink-0 place-items-center"><BrandMark class="h-7 w-7" /></span>
        <h1 class="ml-1 min-w-0 flex-1 truncate text-body font-semibold tracking-tight">Iris Chat</h1>
        <button type="button" class={cn(iconButton, "h-11 w-11")} aria-label="Close the list" onclick={() => side?.close()}><X class="h-5 w-5" aria-hidden="true" /></button>
      {:else}
        <a href={resolve(MODE_START[mode].slice(1))} class="flex min-w-0 flex-1 items-center rounded-md outline-hidden focus-visible:ring-2 focus-visible:ring-ring">
          <span class="grid h-9 w-9 shrink-0 place-items-center"><BrandMark class="h-7 w-7" /></span>
          <span class={cn("ml-1 min-w-0 truncate text-body font-semibold tracking-tight", rail && "sr-only")}>{PRODUCT_NAME}</span>
        </a>
        {#if !rail}
          <button type="button" class={cn(iconButton, "h-8 w-8")} aria-label="Collapse the sidebar" title="Collapse the sidebar" onclick={() => shellLayout.toggle()}><PanelLeft class="h-4 w-4" aria-hidden="true" /></button>
        {/if}
      {/if}
    </div>

    <div class="shrink-0 px-3"><ModeSwitch {rail} class="mb-2" /></div>

    <!-- Only this part changes with the mode. -->
    {#key mode}
      <div class="flex min-h-0 flex-1 flex-col" in:fade={{ duration: motionMs(150) }}>
        {#if mode === "console"}<ConsoleNav />{:else if side}<side.content />{/if}
      </div>
    {/key}

    <div class={cn("shrink-0 space-y-px px-3 pt-2", full ? "pb-[max(0.75rem,env(safe-area-inset-bottom))]" : "pb-3")}>
      <ShellStatus {rail} />
      {#if mode === "console"}<ChattyLauncher {rail} />{/if}
      {#if auth.authenticated && auth.user}
        <div class={cn("flex", rail ? "flex-col" : "items-center")}>
          <DropdownMenu.Root>
            <DropdownMenu.Trigger class="flex min-h-9 min-w-0 flex-1 items-center rounded-md text-left outline-hidden transition-colors hover:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:bg-foreground/5">
              <span class="grid h-9 w-9 shrink-0 place-items-center" aria-hidden="true"><span class="grid h-6 w-6 place-items-center rounded-full bg-card text-caption font-semibold leading-none text-accent-foreground shadow-panel">{initials}</span></span>
              <span class="sr-only">Account menu for </span>
              <span class={cn("min-w-0 truncate text-body", rail && "sr-only")}>{displayName}</span>
            </DropdownMenu.Trigger>
            <DropdownMenu.Content side="top" align="start" class="w-60">
              <div class="px-2.5 py-2">
                <span class="block break-words text-body font-semibold">{displayName}</span>
                {#if auth.user.username && auth.user.username !== displayName}<span class="block break-words text-body-sm text-muted-foreground">{auth.user.username}</span>{/if}
              </div>
              <DropdownMenu.Separator />
              <DropdownMenu.Item onSelect={() => goto(resolve(account.route.slice(1)))}><account.icon class="h-4 w-4 text-muted-foreground" aria-hidden="true" />{account.label}</DropdownMenu.Item>
              {#each ACCOUNT_LINKS.filter((link) => link.hash !== "#appearance") as link (link.hash)}
                <DropdownMenu.Item onSelect={() => goto(resolve(`account${link.hash}`))}><link.icon class="h-4 w-4 text-muted-foreground" aria-hidden="true" />{link.label}</DropdownMenu.Item>
              {/each}
              <DropdownMenu.Separator />
              <DropdownMenu.Item onSelect={() => goto(resolve(manual.route.slice(1)))}><manual.icon class="h-4 w-4 text-muted-foreground" aria-hidden="true" />{manual.label}</DropdownMenu.Item>
              <DropdownMenu.Item onSelect={openShortcuts} aria-keyshortcuts="?"><Keyboard class="h-4 w-4 text-muted-foreground" aria-hidden="true" />Keyboard shortcuts<kbd class="keyboard-key ml-auto" aria-hidden="true">?</kbd></DropdownMenu.Item>
              <DropdownMenu.Separator />
              <DropdownMenu.Item onSelect={signOut}><LogOut class="h-4 w-4 text-muted-foreground" aria-hidden="true" />Sign out</DropdownMenu.Item>
            </DropdownMenu.Content>
          </DropdownMenu.Root>
          <a href={resolve("manual")} class={cn(iconButton, "h-9 w-9 pointer-coarse:h-11 pointer-coarse:w-11", isActive(manual, path) && "bg-foreground/5 text-primary")} aria-label={manual.label} title={manual.label} aria-current={isActive(manual, path) ? "page" : undefined}><manual.icon class="h-4 w-4" aria-hidden="true" /></a>
          <ThemeMenu />
        </div>
      {/if}
      {#if rail && shellLayout.canToggle}
        <button type="button" class={cn(iconButton, "h-9 w-9")} aria-label="Expand the sidebar" title="Expand the sidebar" onclick={() => shellLayout.toggle()}><PanelLeft class="h-4 w-4" aria-hidden="true" /></button>
      {/if}
    </div>
  </svelte:element>
</Tooltip.Provider>
