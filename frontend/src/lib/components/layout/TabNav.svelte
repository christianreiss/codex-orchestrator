<script lang="ts">
  import type { Component } from "svelte";
  import type { HTMLAttributes } from "svelte/elements";
  import { page } from "$app/state";
  import { base } from "#lib/utils/base-path.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { edgeFade } from "#lib/utils/edge-fade.ts";
  import { slideIndicator } from "#lib/utils/slide-indicator.ts";
  import { Badge } from "#lib/components/ui/badge/index.ts";

  export type TabNavItem = {
    /** Must be base-inclusive (e.g. resolve("settings")), same contract as Button's `href`. */
    href: string;
    label: string;
    icon?: Component;
    badge?: string | number;
    /** A count that waits on the operator takes the attention pill; plain counts stay neutral (C1). */
    badgeVariant?: "secondary" | "attention";
    /** Of what the plain badge counts, how many wait on the operator: an attention pill of its own behind it. */
    waiting?: number;
    /** What the badge counts, for screen readers ("2 questions wait for your answer"). */
    badgeLabel?: string;
    /**
     * Base-inclusive path prefix that lights this tab, when it differs from
     * `href` (a tab linking to `/logs/events` that also owns `/logs/mcp`).
     */
    activePath?: string;
    /** For tabs whose choice lives in the query, not in the path: once one item says, the path decides nothing. */
    active?: boolean;
  };

  type Props = HTMLAttributes<HTMLElement> & {
    items: TabNavItem[];
    class?: string;
  };

  let { items, class: className, ...rest }: Props = $props();

  // `path.replace(base, "")` (the pattern used elsewhere in this codebase) would
  // mis-strip a route that merely starts with the same characters as `base`
  // (e.g. base "/admin" against a hypothetical "/administrator" route); anchor
  // the check on a full path segment instead.
  function stripBase(path: string): string {
    if (path === base) return "/";
    if (base && path.startsWith(base + "/")) return path.slice(base.length);
    return path;
  }

  const currentPath = $derived(stripBase(page.url.pathname));

  // Longest matching href wins, so a nested route's tab (e.g. /authoring/agents)
  // takes precedence over its parent (e.g. /authoring) instead of both lighting up.
  const activeHref = $derived.by(() => {
    if (items.some((item) => item.active !== undefined)) return items.find((item) => item.active)?.href ?? null;
    let best: string | null = null;
    for (const item of items) {
      const itemPath = stripBase(item.activePath ?? item.href);
      const matches = currentPath === itemPath || currentPath.startsWith(itemPath + "/");
      if (matches && (best === null || itemPath.length > best.length)) {
        best = itemPath;
      }
    }
    return best;
  });

  // On a phone the strip scrolls; bring the current tab into view so it is not clipped at the edge.
  let strip = $state<HTMLElement | null>(null);
  let mark = $state<HTMLElement>();
  $effect(() => {
    // Counts arrive after the first paint and widen the tabs, so re-run when the items change too.
    activeHref;
    items;
    const frame = requestAnimationFrame(() => {
      const current = strip?.querySelector<HTMLElement>('[aria-current="page"]');
      if (!strip || !current) return;
      strip.scrollTo({ left: current.offsetLeft - (strip.clientWidth - current.offsetWidth) / 2 });
    });
    return () => cancelAnimationFrame(frame);
  });

</script>

{#snippet tab(item: TabNavItem)}
  {@const active = activeHref !== null && (item.active ?? stripBase(item.activePath ?? item.href) === activeHref)}
  <a
    href={item.href}
    class={cn(
      "relative inline-flex min-h-10 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-t-md px-3 text-body font-medium transition-colors duration-operator focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
      active ? "text-foreground" : "text-muted-foreground hover:text-foreground",
    )}
    aria-current={active ? "page" : undefined}
  >
    {#if item.icon}
      <item.icon class="h-4 w-4" />
    {/if}
    {item.label}
    {#if item.badge !== undefined}
      <Badge variant={item.badgeVariant ?? "secondary"} aria-hidden={item.badgeLabel ? "true" : undefined}>{item.badge}</Badge>
      {#if item.badgeLabel}<span class="sr-only">({item.badgeLabel})</span>{/if}
    {/if}
    {#if item.waiting}<Badge variant="attention" aria-hidden="true">{item.waiting}</Badge><span class="sr-only">({item.waiting} {item.waiting === 1 ? "needs" : "need"} you)</span>{/if}
  </a>
{/snippet}

<!-- The hairline belongs to the nav, not to the strip, so it stays whole while the strip scrolls. -->
<nav class={cn("relative isolate min-w-0 max-w-full after:absolute after:inset-x-0 after:bottom-0 after:-z-10 after:h-px after:bg-border", className)} {...rest}>
  <!-- The strip reaches 12 px past the text on both sides, so the first tab starts where the page does. The line under
       the current tab slides to the next one. An edge with more tabs behind it fades. -->
  <div bind:this={strip} use:slideIndicator={{ active: '[aria-current="page"]', mark }} use:edgeFade class="edge-fade relative isolate -mx-3 flex min-w-0 overflow-x-auto [scrollbar-width:none]">
    <span bind:this={mark} class="pointer-events-none absolute left-0 top-0 -z-10 opacity-0 transition-[transform,width,height,opacity] duration-200 ease-operator after:absolute after:inset-x-3 after:bottom-0 after:h-0.5 after:rounded-full after:bg-primary" aria-hidden="true"></span>
    <!-- Keyed by name: an address carries the page's filters and changes while one is typed. -->
    {#each items as item (item.label)}
      {@render tab(item)}
    {/each}
  </div>
</nav>
