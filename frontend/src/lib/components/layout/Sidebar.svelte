<script lang="ts">
  /**
   * The navigation of the console from md up. Every destination is listed under its plain name, all
   * the time: nothing folds, nothing hides behind a group. It lies on the canvas; the page lies on the
   * panel beside it. From the top: where you are, search, the destinations, then what is true for the
   * whole console (ShellStatus), Chatty, and the person signed in.
   *
   * Collapsed (by the operator, and always below lg) it is a rail of icons with tooltips. Icons keep
   * their place while it folds: every row starts with the same 36 px icon cell.
   */
  import { tick } from "svelte";
  import { goto } from "$app/navigation";
  import { page } from "$app/state";
  import { resolve } from "$app/paths";
  import { base } from "#lib/utils/base-path.ts";
  import { RAIL, isActive, navItem, navItemVisible, railMark, type NavItem } from "#lib/nav.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { slideIndicator } from "#lib/utils/slide-indicator.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { commandPalette } from "#lib/stores/command-palette.ts";
  import { signOut } from "#lib/auth/sign-out.ts";
  import { fleetDisabledTitle, useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { engineLabel } from "#lib/constants/engines.ts";
  import * as Tooltip from "#lib/components/ui/tooltip/index.ts";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.ts";
  import BrandMark from "#lib/components/brand/BrandMark.svelte";
  import Keyboard from "@lucide/svelte/icons/keyboard";
  import LogOut from "@lucide/svelte/icons/log-out";
  import PanelLeft from "@lucide/svelte/icons/panel-left";
  import Search from "@lucide/svelte/icons/search";
  import { ACCOUNT_LINKS } from "./account-links";
  import AgentsNavBadge from "./AgentsNavBadge.svelte";
  import ChattyLauncher from "./ChattyLauncher.svelte";
  import HostsNavBadge from "./HostsNavBadge.svelte";
  import PlansNavMark from "./PlansNavMark.svelte";
  import ProjectsNavBadge from "./ProjectsNavBadge.svelte";
  import ReportsNavBadge from "./ReportsNavBadge.svelte";
  import ShellStatus from "./ShellStatus.svelte";
  import ThemeMenu from "./ThemeMenu.svelte";
  import { useChatNav } from "./chat-nav.ts";
  import { usePlansNav } from "./plans-nav.ts";
  import { useBrowserNav } from "./browser-nav.ts";
  import { shellLayout } from "./shell.svelte";
  import { PRODUCT_NAME } from "#lib/product.ts";

  const path = $derived(page.url.pathname.replace(base, "") || "/");
  const group = $derived(page.url.searchParams.get("group"));
  const auth = $derived($authStore);
  const rail = $derived(shellLayout.rail);
  const plansNav = usePlansNav();
  const browserNav = useBrowserNav();
  const chatNav = useChatNav();
  // Engine-specific pages stay listed while their engine is off; the entry says so.
  const fleet = useFleetEngines();
  const listed = (item: NavItem) => navItemVisible(item, { plans: plansNav.visible, browser: browserNav.visible, chat: chatNav.visible }) || isActive(item, path);
  const manual = navItem("manual");
  const account = navItem("account");

  const displayName = $derived(auth.user ? (auth.user.name ?? auth.user.username ?? "?") : "");
  const initials = $derived(displayName.split(/\s+/).filter(Boolean).slice(0, 2).map((word) => word[0]!).join("").toUpperCase() || "?");
  const modifierKey = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? "") ? "⌘" : "Ctrl";

  // A short window scrolls the list; keep the current page in view (only the list scrolls, never the page).
  let nav = $state<HTMLElement>();
  let mark = $state<HTMLElement>();
  $effect(() => {
    void path;
    // An entry that waits for its module's status pushes the ones below it down when it appears.
    void chatNav.visible;
    void plansNav.visible;
    void tick().then(() => nav?.querySelector("[aria-current]")?.scrollIntoView({ block: "nearest" }));
  });

  function openShortcuts(): void {
    // After the menu has closed and returned focus, so the dialog keeps it.
    setTimeout(() => window.dispatchEvent(new CustomEvent("codex:open-shortcuts")), 0);
  }

  const row = "relative flex min-h-(--nav-row) w-full items-center rounded-md text-left text-body outline-hidden transition-colors duration-operator focus-visible:ring-2 focus-visible:ring-ring";
  const cell = "grid h-(--nav-row) w-9 shrink-0 place-items-center";
</script>

{#snippet destination(item: NavItem)}
  {@const Icon = item.icon}
  {@const current = railMark(item, path, group)}
  {@const active = !!current}
  {@const off = item.engine && !$fleet.isEnabled(item.engine)}
  <li>
    <Tooltip.Root disabled={!rail}>
      <Tooltip.Trigger>
        {#snippet child({ props })}
          <a
            {...props}
            href={resolve(item.route.slice(1))}
            class={cn(row, active ? "font-semibold text-foreground" : "font-medium text-foreground/80 hover:bg-foreground/5 hover:text-foreground")}
            aria-current={current}
          >
            <span class={cn(cell, active ? "text-primary" : "text-muted-foreground")}><Icon class="h-4 w-4" aria-hidden="true" /></span>
            <span class={cn("min-w-0 truncate", rail && "sr-only")}>{item.label}</span>
            {#if off}<span class={cn("ml-auto shrink-0 pr-2.5 text-caption text-muted-foreground", rail && "sr-only")} title={fleetDisabledTitle(engineLabel(item.engine!))}>Off</span>{/if}
            {#if item.id === "agents"}<AgentsNavBadge />{:else if item.id === "projects"}<ProjectsNavBadge />{:else if item.id === "hosts"}<HostsNavBadge />{:else if item.id === "reports"}<ReportsNavBadge />{:else if item.id === "plans"}<PlansNavMark />{/if}
          </a>
        {/snippet}
      </Tooltip.Trigger>
      <Tooltip.Portal><Tooltip.Content side="right" sideOffset={8}>{item.label}</Tooltip.Content></Tooltip.Portal>
    </Tooltip.Root>
  </li>
{/snippet}

<Tooltip.Provider delayDuration={200}>
  <aside
    aria-label="Fleet workspace"
    data-rail={rail}
    class={cn("sidebar-surface hidden h-full shrink-0 flex-col overflow-hidden transition-[width] duration-200 ease-operator md:flex", rail ? "w-[3.75rem]" : "w-60")}
  >
    <div class="flex h-14 shrink-0 items-center px-3">
      <a href={resolve("dashboard")} class="flex min-w-0 flex-1 items-center rounded-md outline-hidden focus-visible:ring-2 focus-visible:ring-ring">
        <span class="grid h-9 w-9 shrink-0 place-items-center"><BrandMark class="h-7 w-7" /></span>
        <span class={cn("ml-1 min-w-0 truncate text-body font-semibold tracking-tight", rail && "sr-only")}>{PRODUCT_NAME}</span>
      </a>
      {#if !rail}
        <button type="button" class="grid h-8 w-8 shrink-0 place-items-center rounded-md text-muted-foreground outline-hidden transition-colors hover:bg-foreground/5 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring" aria-label="Collapse the sidebar" title="Collapse the sidebar" onclick={() => shellLayout.toggle()}><PanelLeft class="h-4 w-4" aria-hidden="true" /></button>
      {/if}
    </div>

    <div class="shrink-0 px-3 pb-2">
      <button
        type="button"
        class="flex min-h-9 w-full items-center rounded-md bg-card text-left text-body text-muted-foreground shadow-hairline outline-hidden ring-1 ring-border transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        onclick={() => commandPalette.open()}
        aria-keyshortcuts="Control+K Meta+K"
        title={rail ? `Search (${modifierKey} K)` : undefined}
      >
        <span class="grid h-9 w-9 shrink-0 place-items-center"><Search class="h-4 w-4" aria-hidden="true" /></span>
        <span class={cn("min-w-0 flex-1 truncate", rail && "sr-only")}>Search</span>
        {#if !rail}<kbd class="mr-2.5 shrink-0 font-sans text-caption" aria-hidden="true">{modifierKey} K</kbd>{/if}
      </button>
    </div>

    <nav bind:this={nav} use:slideIndicator={{ active: "[aria-current]", mark }} class="relative isolate min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain px-3 pb-3 pt-1" aria-label="Primary navigation">
      <!-- The current page: one white row that slides from entry to entry. -->
      <span bind:this={mark} class="pointer-events-none absolute left-0 top-0 -z-10 rounded-md bg-card opacity-0 shadow-panel transition-[transform,width,height,opacity] duration-200 ease-operator" aria-hidden="true"></span>
      {#each RAIL as group (group.id)}
        {@const items = group.items.filter(listed)}
        {#if group.label}
          <!-- Folded, a short rule stands where the heading was, so the icons do not move. -->
          <h2 id="nav-{group.id}" class="flex h-(--nav-head) items-end px-2.5 pb-(--nav-gap) text-caption text-muted-foreground">
            <span class={cn(rail && "sr-only")}>{group.label}</span>
            {#if rail}<span class="mb-2 h-px w-4 bg-foreground/15" aria-hidden="true"></span>{/if}
          </h2>
        {/if}
        <ul class="space-y-px" aria-labelledby={group.label ? `nav-${group.id}` : undefined}>
          {#each items as item (item.id)}{@render destination(item)}{/each}
        </ul>
      {/each}
    </nav>

    <div class="shrink-0 space-y-px px-3 pb-3 pt-2">
      <ShellStatus {rail} />
      <ChattyLauncher {rail} />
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
          <a href={resolve("manual")} class={cn("grid h-9 w-9 shrink-0 place-items-center rounded-md pointer-coarse:h-11 pointer-coarse:w-11 outline-hidden transition-colors hover:bg-foreground/5 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring", isActive(manual, path) ? "bg-foreground/5 text-primary" : "text-muted-foreground")} aria-label={manual.label} title={manual.label} aria-current={isActive(manual, path) ? "page" : undefined}><manual.icon class="h-4 w-4" aria-hidden="true" /></a>
          <ThemeMenu />
        </div>
      {/if}
      {#if rail && shellLayout.canToggle}
        <button type="button" class="grid h-9 w-9 place-items-center rounded-md text-muted-foreground outline-hidden transition-colors hover:bg-foreground/5 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring" aria-label="Expand the sidebar" title="Expand the sidebar" onclick={() => shellLayout.toggle()}><PanelLeft class="h-4 w-4" aria-hidden="true" /></button>
      {/if}
    </div>
  </aside>
</Tooltip.Provider>
