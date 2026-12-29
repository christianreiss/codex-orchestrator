<script lang="ts">
  /**
   * The phone's navigation: a bar with the four destinations people return to and "More", which opens
   * every other one. Above the bar one quiet line says what is not normal for the whole console
   * (ShellStatus), and only then. The page's own header is the top bar.
   */
  import { page } from "$app/state";
  import { resolve } from "$app/paths";
  import { base } from "#lib/utils/base-path.ts";
  import { MOBILE_NAV_PRIMARY, RAIL, isActive, isRailActive, navItem, navItemVisible, railMark, type NavItem } from "#lib/nav.ts";
  import { useFleetEngines, fleetDisabledTitle } from "#lib/engines/fleet-engines.ts";
  import { engineLabel } from "#lib/constants/engines.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { commandPalette } from "#lib/stores/command-palette.ts";
  import { signOut } from "#lib/auth/sign-out.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import LogOut from "@lucide/svelte/icons/log-out";
  import Menu from "@lucide/svelte/icons/menu";
  import Search from "@lucide/svelte/icons/search";
  import AgentsNavBadge from "./AgentsNavBadge.svelte";
  import ChattyLauncher from "./ChattyLauncher.svelte";
  import HostsNavBadge from "./HostsNavBadge.svelte";
  import PlansNavMark from "./PlansNavMark.svelte";
  import ProjectsNavBadge from "./ProjectsNavBadge.svelte";
  import ReportsNavBadge from "./ReportsNavBadge.svelte";
  import ShellStatus from "./ShellStatus.svelte";
  import ThemeMenu from "./ThemeMenu.svelte";
  import { chattyDock } from "../chatty/dock.svelte";
  import ModeSwitch from "./ModeSwitch.svelte";
  import { usePlansNav } from "./plans-nav.ts";
  import { useBrowserNav } from "./browser-nav.ts";

  let { height = $bindable(0) }: { /** What the bar covers of the page, status line included; 0 while it is not shown. */ height?: number } = $props();

  const path = $derived(page.url.pathname.replace(base, "") || "/");
  const group = $derived(page.url.searchParams.get("group"));
  const auth = $derived($authStore);
  let menuOpen = $state(false);
  // See Sidebar: engine-specific destinations are annotated, never hidden.
  const fleet = useFleetEngines();
  const plansNav = usePlansNav();
  const browserNav = useBrowserNav();
  const listed = (item: NavItem) => navItemVisible(item, { plans: plansNav.visible, browser: browserNav.visible }) || isActive(item, path);
  // Chatty is the one entry behind More that can wait for the operator.
  const chattyWaits = $derived(chattyDock.launcher?.mark === "needs-you");
  const primaryIds = new Set(MOBILE_NAV_PRIMARY.map((item) => item.id));
  const groups = RAIL.map((group) => ({ ...group, items: group.items.filter((item) => !primaryIds.has(item.id)) }));
  const menuActive = $derived(!MOBILE_NAV_PRIMARY.some((item) => isRailActive(item, path)));
  const footer = [navItem("account"), navItem("manual")];

  async function signOutFromMenu() {
    menuOpen = false;
    await signOut();
  }
  function search() {
    menuOpen = false;
    commandPalette.open();
  }

  const tab = "relative flex h-full w-full min-w-0 flex-col items-center justify-center gap-[3px] rounded-md text-caption outline-hidden transition-colors focus-visible:ring-2 focus-visible:ring-ring";
  const row = "flex min-h-11 items-center rounded-md text-body outline-hidden transition-colors focus-visible:ring-2 focus-visible:ring-ring";
  const cell = "grid h-11 w-11 shrink-0 place-items-center";
</script>

<div bind:offsetHeight={height} class="fixed inset-x-0 bottom-0 z-40 md:hidden">
  <ShellStatus class="border-t bg-popover px-2" />
  <!-- The bar is a size container: when it is narrower than 19.5rem (a 320 px phone at 200 % text) the
       labels no longer fit, so the tabs show only their icons and keep the label as their accessible name
       (ACC-4). Spacing, icons and the badge are in px so five 44 px targets still fit. -->
  <nav class="mobile-tabbar @container border-t bg-canvas pb-[env(safe-area-inset-bottom)]" aria-label="Mobile primary navigation">
    <ul class="grid h-16 grid-cols-5 gap-[4px] px-[8px] py-[4px] @max-[19.5rem]:h-[64px]">
      {#each MOBILE_NAV_PRIMARY as item (item.id)}
        {@const Icon = item.icon}
        {@const active = isRailActive(item, path)}
        <li>
          <a href={resolve(item.route.slice(1))} class={cn(tab, active ? "font-semibold text-foreground" : "text-muted-foreground")} aria-current={railMark(item, path, group)}>
            <span class={cn("grid h-[26px] w-[44px] place-items-center rounded-full transition-colors duration-operator", active && "bg-accent text-accent-foreground")}><Icon class="h-[20px] w-[20px]" aria-hidden="true" /></span>
            <span class="max-w-full truncate @max-[19.5rem]:sr-only">{item.label}</span>{#if item.id === "agents"}<AgentsNavBadge variant="tab" />{:else if item.id === "projects"}<ProjectsNavBadge variant="tab" />{:else if item.id === "hosts"}<HostsNavBadge variant="tab" />{/if}
          </a>
        </li>
      {/each}
      <li>
        <button type="button" class={cn(tab, menuActive || menuOpen ? "font-semibold text-foreground" : "text-muted-foreground")} onclick={() => (menuOpen = true)} aria-label={chattyWaits ? "More: open navigation menu (Chatty needs you)" : "More: open navigation menu"} aria-expanded={menuOpen} aria-current={menuActive ? "true" : undefined}>
          <span class={cn("relative grid h-[26px] w-[44px] place-items-center rounded-full transition-colors duration-operator", menuActive && "bg-accent text-accent-foreground")}><Menu class="h-[20px] w-[20px]" aria-hidden="true" />{#if chattyWaits}<span class="absolute right-[6px] top-0 h-[10px] w-[10px] rounded-full bg-warning ring-2 ring-canvas" aria-hidden="true"></span>{/if}</span>
          <span class="@max-[19.5rem]:sr-only">More</span>
        </button>
      </li>
    </ul>
  </nav>
</div>

<Sheet.Root bind:open={menuOpen}>
  <Sheet.Content side="bottom" class="max-h-[88dvh] overflow-y-auto overscroll-contain px-3 pb-[calc(1rem+env(safe-area-inset-bottom))] pt-3">
    <Sheet.Header class="sr-only"><Sheet.Title>Navigation</Sheet.Title><Sheet.Description>Every page of the console</Sheet.Description></Sheet.Header>
    <ModeSwitch class="mb-3 mr-12" onnavigate={() => (menuOpen = false)} />
    <button type="button" class="flex min-h-11 w-full items-center rounded-lg bg-muted text-left text-body text-muted-foreground outline-hidden focus-visible:ring-2 focus-visible:ring-ring" onclick={search}>
      <span class={cell}><Search class="h-4 w-4" aria-hidden="true" /></span>Search
    </button>
    <div class="mt-3 space-y-1">
      <ChattyLauncher cell={cell} class="min-h-11" current="bg-accent text-accent-foreground" onopen={() => (menuOpen = false)} />
    </div>
    {#each groups as part (part.id)}
      {@const items = part.items.filter(listed)}
      <section aria-labelledby={part.label ? `menu-${part.id}` : undefined} aria-label={part.label ? undefined : "Main"}>
        {#if part.label}<h2 id="menu-{part.id}" class="px-3 pb-1 pt-4 text-caption text-muted-foreground">{part.label}</h2>{/if}
        <ul class="grid gap-x-2 min-[26rem]:grid-cols-2">
          {#each items as item (item.id)}
            {@const Icon = item.icon}
            {@const active = isRailActive(item, path)}
            <li>
              <a href={resolve(item.route.slice(1))} class={cn(row, active ? "bg-accent font-semibold text-accent-foreground" : "hover:bg-muted")} onclick={() => (menuOpen = false)} aria-current={railMark(item, path, group)}>
                <span class={cn(cell, !active && "text-muted-foreground")}><Icon class="h-[18px] w-[18px]" aria-hidden="true" /></span>
                <span class="min-w-0 flex-1 pr-2">{item.label}{#if item.engine && !$fleet.isEnabled(item.engine)}<span class="block text-body-sm font-normal text-muted-foreground">{fleetDisabledTitle(engineLabel(item.engine))}</span>{/if}</span>
                {#if item.id === "reports"}<ReportsNavBadge />{:else if item.id === "plans"}<PlansNavMark variant="menu" />{/if}
              </a>
            </li>
          {/each}
        </ul>
      </section>
    {/each}
    {#if auth.authenticated && auth.user}
      <section class="mt-4 border-t pt-2" aria-label="Your account">
        <div class="flex items-center gap-1">
          <p class="min-w-0 flex-1 truncate px-3 text-body-sm text-muted-foreground">{auth.user.name ?? auth.user.username}</p>
          <ThemeMenu class="h-11 w-11" />
        </div>
        <ul class="grid gap-x-2 min-[26rem]:grid-cols-2">
          {#each footer as item (item.id)}
            {@const Icon = item.icon}
            <li><a href={resolve(item.route.slice(1))} class={cn(row, isActive(item, path) ? "bg-accent font-semibold text-accent-foreground" : "hover:bg-muted")} onclick={() => (menuOpen = false)} aria-current={isActive(item, path) ? "page" : undefined}><span class={cn(cell, "text-muted-foreground")}><Icon class="h-[18px] w-[18px]" aria-hidden="true" /></span>{item.label}</a></li>
          {/each}
          <li><button type="button" class={cn(row, "w-full text-left hover:bg-muted")} onclick={signOutFromMenu}><span class={cn(cell, "text-muted-foreground")}><LogOut class="h-[18px] w-[18px]" aria-hidden="true" /></span>Sign out</button></li>
        </ul>
      </section>
    {/if}
  </Sheet.Content>
</Sheet.Root>
