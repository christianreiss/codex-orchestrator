<script lang="ts">
  /**
   * What the console puts into the sidebar: search, then every destination under its plain name, all the
   * time: nothing folds, nothing hides behind a group. In the rail the names become tooltips.
   */
  import { tick } from "svelte";
  import { page } from "$app/state";
  import { resolve } from "$app/paths";
  import { base } from "#lib/utils/base-path.ts";
  import { RAIL, isActive, navItemVisible, railMark, type NavItem } from "#lib/nav.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { slideIndicator } from "#lib/utils/slide-indicator.ts";
  import { commandPalette } from "#lib/stores/command-palette.ts";
  import { fleetDisabledTitle, useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { engineLabel } from "#lib/constants/engines.ts";
  import * as Tooltip from "#lib/components/ui/tooltip/index.ts";
  import Search from "@lucide/svelte/icons/search";
  import AgentsNavBadge from "./AgentsNavBadge.svelte";
  import HostsNavBadge from "./HostsNavBadge.svelte";
  import PlansNavMark from "./PlansNavMark.svelte";
  import ProjectsNavBadge from "./ProjectsNavBadge.svelte";
  import ReportsNavBadge from "./ReportsNavBadge.svelte";
  import { usePlansNav } from "./plans-nav.ts";
  import { useBrowserNav } from "./browser-nav.ts";
  import { shellLayout } from "./shell.svelte";
  import { sideCell, sideHead, sideMark, sideRow } from "./side-rows.ts";

  const path = $derived(page.url.pathname.replace(base, "") || "/");
  const group = $derived(page.url.searchParams.get("group"));
  const rail = $derived(shellLayout.rail);
  const plansNav = usePlansNav();
  const browserNav = useBrowserNav();
  // Engine-specific pages stay listed while their engine is off; the entry says so.
  const fleet = useFleetEngines();
  const listed = (item: NavItem) => navItemVisible(item, { plans: plansNav.visible, browser: browserNav.visible }) || isActive(item, path);
  const modifierKey = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? "") ? "⌘" : "Ctrl";

  // A short window scrolls the list; keep the current page in view (only the list scrolls, never the page).
  let nav = $state<HTMLElement>();
  let mark = $state<HTMLElement>();
  $effect(() => {
    void path;
    // An entry that waits for its module's status pushes the ones below it down when it appears.
    void plansNav.visible;
    void tick().then(() => nav?.querySelector("[aria-current]")?.scrollIntoView({ block: "nearest" }));
  });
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
            class={cn(sideRow, active ? "font-semibold text-foreground" : "font-medium text-foreground/80 hover:bg-foreground/5 hover:text-foreground")}
            aria-current={current}
          >
            <span class={cn(sideCell, active ? "text-primary" : "text-muted-foreground")}><Icon class="h-4 w-4" aria-hidden="true" /></span>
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

<nav bind:this={nav} use:slideIndicator={{ active: "[aria-current]", mark }} class="relative isolate min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain px-3 pb-2 pt-1" aria-label="Primary navigation">
  <!-- The current page: one white row that slides from entry to entry. -->
  <span bind:this={mark} class={sideMark} aria-hidden="true"></span>
  {#each RAIL as group (group.id)}
    {@const items = group.items.filter(listed)}
    {#if group.label}
      <!-- Folded, a short rule stands where the heading was, so the icons do not move. -->
      <h2 id="nav-{group.id}" class={sideHead}>
        <span class={cn(rail && "sr-only")}>{group.label}</span>
        {#if rail}<span class="mb-2 h-px w-4 bg-foreground/15" aria-hidden="true"></span>{/if}
      </h2>
    {/if}
    <ul class="space-y-px" aria-labelledby={group.label ? `nav-${group.id}` : undefined}>
      {#each items as item (item.id)}{@render destination(item)}{/each}
    </ul>
  {/each}
</nav>
