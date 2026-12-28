<script lang="ts">
  /**
   * The one page frame. Its header is the only bar on the screen: where the page belongs, its name and
   * its actions, always in view. Under it one line says how things stand (`verdict`) or, for a page
   * without a state, what it is for (`description`). Then the content.
   *
   * Order rule for everything below: what needs the operator, data, then settings on demand,
   * destructive actions last.
   *
   * On a phone the header is the app bar: a back button instead of the trail, and the actions move
   * under the title line unless the page keeps them compact (`inlineActions`).
   */
  import type { Snippet } from "svelte";
  import { MediaQuery } from "svelte/reactivity";
  import { innerHeight } from "svelte/reactivity/window";
  import { page } from "$app/state";
  import { resolve } from "$app/paths";
  import ChevronLeft from "@lucide/svelte/icons/chevron-left";
  import MutationNotice from "#lib/components/feedback/MutationNotice.svelte";
  import AreaTabs from "#lib/components/layout/AreaTabs.svelte";
  import { areaFor, getBreadcrumbs, inSettings } from "#lib/nav.ts";
  import { base } from "#lib/utils/base-path.ts";
  import { cn } from "#lib/utils/cn.ts";
  import VerdictLine from "#lib/verdict/VerdictLine.svelte";
  import type { Verdict } from "#lib/verdict/verdict.ts";
  import HostName from "./HostName.svelte";
  import ModuleSwitch from "./ModuleSwitch.svelte";
  import { PRODUCT_NAME } from "#lib/product.ts";

  type Props = {
    title: string;
    /** One short line: what this page is for. Shown while there is no verdict. */
    description?: string;
    /** The page's verdict sentence (Direction B); it takes the description's place under the title. */
    verdict?: Verdict | null;
    /** One object's state line in the verdict's place, when it needs more than words: a `StatusDot`, a running time. */
    status?: Snippet;
    /** `narrow` for forms and documents, `wide` for tables, `full` for a board, which takes every column it can show. */
    width?: "narrow" | "default" | "wide" | "full";
    /** The module's on/off switch: a rare choice, so it sits behind the header's options button. */
    toggle?: { label: string; checked: boolean; disabled?: boolean; /** Why the switch is disabled, when the reason is a missing capability. */ disabledReason?: string; /** One line: what switching it off does. */ hint?: string; onChange: (next: boolean) => void };
    actions?: Snippet;
    /** Tabs or filters that belong to the header block. */
    subheader?: Snippet;
    /** Keep the actions beside the title on phones too (compact icon actions), instead of a row below it. */
    inlineActions?: boolean;
    /**
     * The verdict below 640 px: "full", or "lead" (only its lead; the sections right below state
     * the parts), or "hidden" (the first group of the list, a tab's count or the rows say the same).
     */
    phoneVerdict?: "full" | "lead" | "hidden";
    /** A workspace that needs the height: from md, title, verdict and actions share one row. */
    dense?: boolean;
    /** The content reaches the panel's edges (a workspace with its own columns): a fixed hairline under the header, no gutter below it. */
    flush?: boolean;
    /** The title is an identifier (FQDN, slug): set it in the monospace face. */
    monoTitle?: boolean;
    /** Route of the object this frame names, when the location is one of its tabs ("/projects/fleet" on its board). */
    at?: string;
    children?: Snippet;
    class?: string;
  };
  let { title, description, verdict = null, status, width = "default", toggle, actions, subheader, inlineActions = false, phoneVerdict = "full", dense = false, flush = false, monoTitle = false, at, children, class: className }: Props = $props();

  const phone = new MediaQuery("max-width: 767px");
  const path = $derived(page.url.pathname.replace(base, "") || "/");
  const ancestors = $derived(getBreadcrumbs(at ?? path, title).slice(0, -1).filter((crumb) => crumb.route));
  const back = $derived(ancestors.at(-1));
  // Beside a settings page the menu already says where it belongs.
  const inMenu = $derived(inSettings(path));
  const tabs = $derived(areaFor(path));
  const below = $derived(phone.current && !inlineActions);
  const lead = $derived(!!verdict || !!description || !!status || (below && !!actions) || tabs.length > 0);
  // Below 640 px a calm sentence is not drawn: alone in its row it leaves no gap there either.
  const unsaid = $derived(phoneVerdict === "hidden" || (phoneVerdict === "lead" && !!verdict?.lead.calm));
  const alone = $derived(flush || (!!verdict && !tabs.length && !(below && actions)));
  let headerHeight = $state(0);
  // A header that would cover a quarter of the screen (large text, a long name on a small phone) scrolls away with the page.
  const pinned = $derived(headerHeight <= (innerHeight.current ?? Infinity) / 4);

  const measure = { narrow: "max-w-[48rem]", default: "max-w-[74rem]", wide: "max-w-[112rem]", full: "max-w-none" } as const;
  // Never narrower than the 0.75rem a list reaches beyond its text (`RowList`, `DataTable`), so large text does not scroll sideways.
  const gutter = "px-[max(min(1rem,5vw),0.75rem)] md:px-6 lg:px-8";
  const span = $derived(flush ? "max-w-none" : measure[width]);
</script>

<svelte:head><title>{title} · {PRODUCT_NAME}</title></svelte:head>

<div class={cn("page flex w-full min-w-0 flex-col", className)} data-flush={flush || undefined} style:--page-top="{pinned ? headerHeight : 0}px">
  <header bind:offsetHeight={headerHeight} class={cn("page-header pt-[env(safe-area-inset-top)]", flush && "border-border", !pinned && "static")}>
    <div class={cn("flex min-h-14 flex-wrap items-center gap-x-3 gap-y-1 pb-1 pt-2 md:min-h-[3.75rem] md:pt-3.5", flush && "md:pb-3.5", gutter, span)}>
      {#if back}
        <a href={resolve(back.route!.slice(1))} class={cn("-ml-2.5 grid h-10 w-9 shrink-0 place-items-center pointer-coarse:h-11 pointer-coarse:w-11 rounded-md text-muted-foreground outline-hidden transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring", inMenu ? "lg:hidden" : "md:hidden")} aria-label="Back to {back.label}"><ChevronLeft class="h-5 w-5" aria-hidden="true" /></a>
      {/if}
      <!-- A floor for the name: with large text the actions move under it instead of squeezing it to pieces; at normal text two actions still fit beside it on a phone. -->
      <div class={cn("min-w-[min(70%,6.25rem)] flex-1", dense && "md:flex md:flex-wrap md:items-baseline md:gap-x-4")}>
        <div class="flex min-w-0 flex-wrap items-baseline gap-x-2">
          {#if ancestors.length && !inMenu}
            <nav class="max-md:hidden" aria-label="Breadcrumb">
              <ol class={cn("flex items-baseline gap-x-2 font-normal text-muted-foreground", monoTitle ? "text-title" : "text-h1")}>
                {#each ancestors as crumb (crumb.route)}
                  <li class="flex items-baseline gap-x-2"><a href={resolve(crumb.route!.slice(1))} class="rounded-sm outline-hidden transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">{crumb.label}</a><span class="text-border" aria-hidden="true">/</span></li>
                {/each}
              </ol>
            </nav>
          {/if}
          <!-- A hostname title is drawn in label pieces (HostName); its accessible name stays the name itself. -->
          <h1 aria-label={monoTitle ? title : undefined} class={cn("min-w-0 text-title [overflow-wrap:anywhere]", monoTitle ? "font-mono" : "md:text-h1")}>{#if monoTitle}<HostName name={title} />{:else}{title}{/if}</h1>
        </div>
        {#if dense && verdict}<VerdictLine {verdict} compact={phoneVerdict === "lead"} class={cn("max-md:hidden")} />{/if}
      </div>
      {#if (actions && !below) || toggle}
        <div class="flex min-w-0 max-w-full flex-wrap items-center gap-2">
          <!-- The filled button of the page stands last (NAV-3). -->
          {#if toggle}<ModuleSwitch {title} {...toggle} />{/if}
          {#if !below}{@render actions?.()}{/if}
        </div>
      {/if}
    </div>
  </header>
  <div class={cn("flex min-h-0 min-w-0 flex-1 animate-arrive flex-col", !flush && ["gap-3 pb-6 sm:gap-4 md:pb-12", !lead && "pt-2", gutter], span)}>
    {#if lead}
      <div class={cn("flex flex-col gap-3 empty:hidden", flush && ["py-2", gutter, dense && "md:hidden"], unsaid && alone && "max-sm:hidden")}>
        {#if verdict}<VerdictLine {verdict} compact={phoneVerdict === "lead"} class={cn("max-w-3xl", phoneVerdict === "hidden" && "max-sm:hidden", dense && "md:hidden")} />
        {:else if status}<div class="flex max-w-3xl flex-wrap items-center gap-x-2 gap-y-1 text-body text-muted-foreground" data-testid="page-status">{@render status()}</div>
        {:else if description}<p class="max-w-3xl text-body text-muted-foreground">{description}</p>{/if}
        {#if below && actions}<div class="flex flex-wrap items-center gap-2">{@render actions()}</div>{/if}
        {#if tabs.length}<AreaTabs {tabs} />{/if}
      </div>
    {/if}
    {#if flush}<div class={cn("py-3 empty:hidden", gutter)}><MutationNotice /></div>{:else}<MutationNotice />{/if}
    {@render subheader?.()}
    {@render children?.()}
  </div>
</div>
