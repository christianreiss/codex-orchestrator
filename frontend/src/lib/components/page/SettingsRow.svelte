<script lang="ts">
  /**
   * One setting: its name, one line of what it does, and at the right its control or its current value.
   *
   *   `control`   a switch, a select or a small button, used right there
   *   `value`     the current value in words; with `children` the row opens its editor below itself,
   *               with `href` it leads to the page that owns it, with `onclick` it opens a sheet
   *   both        `expandable`: the control works right there and the name opens the rest below
   *
   * An editor is only on screen while someone edits; a link that names the row (`#id`) opens it. The
   * row says everything in one line; the finer print goes into `info` (an info mark) or the manual.
   * `pending`, `saved` and `error` report the save beside the control, so no page writes its own.
   */
  import type { Component, Snippet } from "svelte";
  import { untrack } from "svelte";
  import { slide } from "svelte/transition";
  import { prefersReducedMotion } from "svelte/motion";
  import Check from "@lucide/svelte/icons/check";
  import ChevronDown from "@lucide/svelte/icons/chevron-down";
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  import Info from "@lucide/svelte/icons/info";
  import LoaderCircle from "@lucide/svelte/icons/loader-circle";
  import { page } from "$app/state";
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import { InfoTip } from "#lib/components/ui/tooltip/index.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { INFO_MARK, INFO_ROOM } from "./info-mark.ts";
  import RowFailure from "./RowFailure.svelte";

  type Props = {
    /** Anchor of the row, so a link or the settings search lands on it. */
    id?: string;
    label: string;
    /** Id of the control the label names. */
    labelFor?: string;
    description?: string;
    /** Id of the description, for `aria-describedby` of the control. */
    descriptionId?: string;
    icon?: Component;
    /** A row per engine: its logo in the icon's place. */
    engine?: string;
    value?: string;
    control?: Snippet;
    href?: string;
    onclick?: () => void;
    /** Kept visible under the description: an exception, or a consequence that applies right now. */
    note?: Snippet;
    /** The finer print behind an info mark beside the label. */
    info?: Snippet;
    /** The editor, below the row while `open`. Beside a `control` it is an extra block the caller opens, or the name with `expandable`. */
    children?: Snippet;
    expandable?: boolean;
    open?: boolean;
    /** The editor holds changes nobody saved: said in the value's place while the row is closed. */
    dirty?: boolean;
    disabled?: boolean;
    pending?: boolean;
    /** The last change is stored. Turn it on once per save; the mark fades by itself. */
    saved?: boolean;
    error?: string | null;
    onRetry?: () => void;
    /** "Retry <what>" is written as "Retry"; the rest names it for a screen reader. */
    retryLabel?: string;
    testId?: string;
    class?: string;
  };
  let {
    id, label, labelFor, description, descriptionId, icon: Icon, engine, value, control, href, onclick, note, info, children, expandable = false, open = $bindable(false),
    dirty = false, disabled = false, pending = false, saved = false, error = null, onRetry, retryLabel = "Try again", testId, class: className,
  }: Props = $props();
  const uid = $props.id();

  const opens = $derived(!href && !!children && (!control || expandable));
  const acts = $derived(!disabled && (!!href || opens || !!onclick));
  const name = "rounded-sm text-left outline-hidden after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring";

  $effect(() => {
    const hash = page.url.hash;
    untrack(() => { if (id && opens && hash === `#${id}`) open = true; });
  });
</script>

<div {id} class={cn("scroll-mt-20", className)} data-row data-testid={testId}>
  <div class={cn("relative flex min-h-13 flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 transition-colors duration-100", acts && "hover:bg-muted")}>
    <!-- Mark and text are one block, so the mark stays on the name's line however tall the control makes the row. -->
    <div class="flex min-w-0 flex-1 basis-32 items-start gap-x-4">
      {#if engine}<EngineMark {engine} class="mt-0.5" />
      {:else if Icon}<Icon class="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground max-sm:hidden" aria-hidden="true" />{/if}
      <div class="min-w-0 flex-1">
        <!-- The name and its info mark are one line of text: the mark follows the last word. A button is always a box of its own:
             it covers the row, and the name beside it is plain text. -->
        <div class={cn("min-w-0 text-body font-medium", info && INFO_ROOM)}>
          {#if href}<a {href} class={name}>{label}</a>
          {:else if opens || onclick}<button type="button" class={cn(name, "-ml-1 inline-block h-4 w-1 align-middle")} aria-label={label} {disabled} aria-expanded={opens ? open : undefined} aria-controls={opens ? `${uid}-editor` : undefined} onclick={opens ? () => (open = !open) : onclick}></button><span aria-hidden="true">{label}</span>
          {:else if labelFor}<label for={labelFor}>{label}</label>
          {:else}<h3 class="inline">{label}</h3>{/if}{#if info}<InfoTip label="About {label}" side="top" class="relative z-10 {INFO_MARK}"><Info class="h-3.5 w-3.5" aria-hidden="true" />{#snippet content()}<div class="space-y-1.5 text-body-sm">{@render info?.()}</div>{/snippet}</InfoTip>{/if}
        </div>
        {#if description}<p id={descriptionId} class="text-body-sm text-muted-foreground">{description}</p>{/if}
        {@render note?.()}
      </div>
    </div>
    <!-- ml-auto: a value that wraps under the label keeps the right edge, so chevrons and switches stay in one column.
         A value in words breaks into two lines there; a select cannot, so it may take the whole line. -->
    <div class={cn("ml-auto flex max-w-full shrink-0 items-center gap-2 empty:hidden", !control && "max-sm:max-w-[min(100%,max(60%,9rem))]")}>
      {#if pending}<LoaderCircle class="h-4 w-4 animate-spin text-muted-foreground [animation-delay:200ms]" aria-hidden="true" />{:else if saved}<Check class="h-4 w-4 animate-saved text-live" aria-hidden="true" />{/if}
      {#if control}
        {#if expandable && dirty && !open}<span class="text-body-sm font-medium text-warning">Unsaved changes</span>{/if}
        <div class="row-control relative z-10 flex min-w-0 items-center gap-2">{@render control()}</div>
      {:else if dirty && !open}<span class="text-body-sm font-medium text-warning">Unsaved changes</span>
      {:else if value}<span class={cn("min-w-0 text-right text-body text-muted-foreground transition-opacity", opens && open && "opacity-0 max-sm:hidden")} aria-hidden={opens && open}>{value}</span>{/if}
      {#if opens}<ChevronDown class={cn("h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-200 ease-operator", open && "rotate-180")} aria-hidden="true" />
      {:else if href || (onclick && !control)}<ChevronRight class="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />{/if}
    </div>
  </div>
  <p role="status" class="sr-only">{pending ? `Saving ${label}` : saved ? `Saved: ${label}` : ""}</p>
  {#if error}
    <RowFailure class="px-4 pb-3" text={error} {onRetry} {retryLabel} />
  {/if}
  {#if children && open}
    <div id="{uid}-editor" transition:slide={{ duration: prefersReducedMotion.current ? 0 : 180 }}>
      <div class="space-y-4 px-4 pb-4 pt-1">{@render children()}</div>
    </div>
  {/if}
</div>
