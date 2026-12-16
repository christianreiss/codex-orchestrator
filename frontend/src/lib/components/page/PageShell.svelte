<script lang="ts">
  import MutationNotice from "#lib/components/feedback/MutationNotice.svelte";
  /**
   * The one page frame. Title row (name, one-line purpose, actions), optional
   * module switch, then content. Order rule for everything below it:
   * data first, actions second, settings behind a gear, destructive last.
   */
  import type { Snippet } from "svelte";
  import { cn } from "#lib/utils/cn.ts";
  import HostName from "./HostName.svelte";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import VerdictLine from "#lib/verdict/VerdictLine.svelte";
  import type { Verdict } from "#lib/verdict/verdict.ts";

  type Props = {
    title: string;
    description?: string;
    /** The page's verdict sentence (Direction B); it takes the description's place under the title. */
    verdict?: Verdict | null;
    /** `narrow` for forms and documents, `wide` for tables and boards. */
    width?: "narrow" | "default" | "wide";
    /** A module on/off switch rendered in the header (never above the content). */
    toggle?: { label: string; checked: boolean; disabled?: boolean; /** Why the switch is disabled, when the reason is a missing capability. */ disabledReason?: string; onChange: (next: boolean) => void };
    actions?: Snippet;
    /** Stat strip, tabs or filters that belong to the header block. */
    subheader?: Snippet;
    /** Keep the actions beside the title on phones too (compact icon actions), instead of a row below it. */
    inlineActions?: boolean;
    /**
     * The verdict below 640 px: "full", or "lead" (only its lead; the sections right below state
     * the parts), or "hidden" (the list's own section headings say the same, with the same counts).
     */
    phoneVerdict?: "full" | "lead" | "hidden";
    /** A workspace that needs the height: from md, title, verdict and actions share one slim row. */
    dense?: boolean;
    /** The title is an identifier (FQDN, slug): set it in the monospace face. */
    monoTitle?: boolean;
    children?: Snippet;
    class?: string;
  };
  let { title, description, verdict = null, width = "default", toggle, actions, subheader, inlineActions = false, phoneVerdict = "full", dense = false, monoTitle = false, children, class: className }: Props = $props();

  const maxWidth = { narrow: "max-w-3xl", default: "max-w-6xl", wide: "max-w-none" } as const;
</script>

<svelte:head><title>{title} · Codex Orchestrator</title></svelte:head>

<div class={cn("flex min-w-0 w-full flex-col gap-4", maxWidth[width], className)}>
  <header class={cn("flex justify-between gap-3", inlineActions ? "flex-row flex-wrap items-start max-md:gap-y-1" : "flex-col items-stretch md:flex-row md:items-start", dense && "md:items-center")}>
    <div class={cn("min-w-0 flex-1", inlineActions && "max-md:contents", dense && "md:flex md:flex-wrap md:items-baseline md:gap-x-4")}>
      <!-- A hostname title is drawn in label pieces (HostName); its accessible name stays the name itself. -->
      <h1 aria-label={monoTitle ? title : undefined} class={cn("text-h1 [overflow-wrap:anywhere]", monoTitle && "font-mono", inlineActions && "max-md:min-h-11 max-md:flex-1 max-md:content-center")}>{#if monoTitle}<HostName name={title} />{:else}{title}{/if}</h1>
      {#if verdict}<VerdictLine {verdict} compact={phoneVerdict === "lead"} class={cn("mt-1 max-w-3xl", inlineActions && "max-md:order-last max-md:mt-0 max-md:w-full", phoneVerdict === "hidden" && "max-sm:hidden", dense && "md:mt-0")} />
      {:else if description}<p class={cn("mt-0.5 max-w-2xl text-body-sm text-muted-foreground", inlineActions && "max-md:order-last max-md:mt-0 max-md:w-full")}>{description}</p>{/if}
    </div>
    <div class="flex min-w-0 flex-wrap items-center gap-2 md:max-w-[60%] md:justify-end">
      {#if toggle}
        <label class="flex items-center gap-2 text-body-sm text-muted-foreground" title={toggle.disabled ? toggle.disabledReason : undefined}>
          {toggle.label}
          <Switch checked={toggle.checked} disabled={toggle.disabled} onCheckedChange={toggle.onChange} aria-label={toggle.label} />
        </label>
      {/if}
      {@render actions?.()}
    </div>
  </header>
  <MutationNotice />
  {@render subheader?.()}
  {@render children?.()}
</div>
