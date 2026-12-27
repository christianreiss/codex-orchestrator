<script lang="ts">
  /**
   * A page's verdict sentence under its title (Direction B): the lead, with a glyph only when the
   * operator must act (C1), then the parts in the shared order, separated by middle dots. The calm
   * lead ("Nothing needs you") is not drawn (operator decision 2026-12-16): the sentence then starts
   * with its first part, capitalised, and is left out entirely when there is no part. Glyph and words
   * carry the state, colour only repeats it (VIS-4). A part with a link opens its owner; links are
   * inline text, so the sentence wraps like prose at any width and text size. `compact` keeps only
   * the lead below 640 px, for a page whose sections right below state the parts (Overview, Agents):
   * what needs the operator then starts within the first screen at 320 px and 200 % text; with a
   * calm lead nothing is left there, so the line hides below 640 px.
   */
  import { resolve } from "$app/paths";
  import { DangerIcon, WarningIcon } from "./tone-icons";
  import { cn } from "#lib/utils/cn.ts";
  import type { Verdict, VerdictTone } from "./verdict";

  let { verdict, compact = false, class: className }: { verdict: Verdict; compact?: boolean; class?: string } = $props();

  const TONE: Record<VerdictTone, string> = {
    ok: "text-muted-foreground",
    warning: "text-warning",
    danger: "text-destructive",
    muted: "text-muted-foreground",
  };
  /** The dot stays with the part before it, so no line starts with one. */
  const DOT = "\u00a0· ";
  const showLead = $derived(!verdict.lead.calm);
  const shown = $derived(showLead || verdict.parts.length > 0);
  // Without a lead the first part opens the sentence.
  const opening = (text: string, i: number): string => (!showLead && i === 0 ? text.charAt(0).toUpperCase() + text.slice(1) : text);
</script>

{#if shown}
<p class={cn("text-body leading-snug [text-wrap:pretty]", compact && !showLead && "max-sm:hidden", className)} data-testid="verdict" data-tone={verdict.lead.tone}>
  {#if showLead}<span class={cn("font-medium", TONE[verdict.lead.tone])} data-testid="verdict-lead">
    <!-- The glyph sits in the text run, at the text's cap height, so it scales with it. -->
    {#if verdict.lead.tone === "danger"}<DangerIcon class="mb-0.5 mr-1 inline-block h-[1em] w-[1em]" aria-hidden="true" data-glyph="cross" />
    {:else if verdict.lead.tone === "warning"}<WarningIcon class="mb-0.5 mr-1 inline-block h-[1em] w-[1em]" aria-hidden="true" data-glyph="warning" />{/if}{verdict.lead.text}</span>{/if}{#each verdict.parts as part, i (i)}<span class={cn(compact && "max-sm:hidden")} data-testid="verdict-part" data-tone={part.tone}>{#if showLead || i > 0}<span class="text-muted-foreground" aria-hidden="true">{DOT}</span><span class="sr-only">; </span>{/if}{#if part.href}<a href={resolve(part.href.slice(1))} class={cn("rounded underline-offset-2 outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-ring", TONE[part.tone], part.tone !== "muted" && "font-medium")}>{opening(part.text, i)}</a>{:else}<span class={cn(TONE[part.tone], part.tone !== "muted" && "font-medium")}>{opening(part.text, i)}</span>{/if}</span>{/each}
</p>
{/if}
