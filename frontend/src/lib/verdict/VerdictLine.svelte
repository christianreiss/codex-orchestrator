<script lang="ts">
  /**
   * A page's verdict sentence under its title (Direction B): a status glyph and the lead, then the
   * parts in the shared order, separated by middle dots. Glyph and words carry the state, colour
   * only repeats it (VIS-4). A part with a link opens its owner; links are inline text, so the
   * sentence wraps like prose at any width and text size. `compact` keeps only the lead below
   * 640 px, for a page whose sections right below state the parts (Overview, Agents): what needs
   * the operator then starts within the first screen at 320 px and 200 % text.
   */
  import { resolve } from "$app/paths";
  import Check from "@lucide/svelte/icons/check";
  import CircleAlert from "@lucide/svelte/icons/circle-alert";
  import TriangleAlert from "@lucide/svelte/icons/triangle-alert";
  import { cn } from "#lib/utils/cn.ts";
  import type { Verdict, VerdictTone } from "./verdict";

  let { verdict, compact = false, class: className }: { verdict: Verdict; compact?: boolean; class?: string } = $props();

  const TONE: Record<VerdictTone, string> = {
    ok: "text-foreground",
    warning: "text-warning",
    danger: "text-destructive",
    muted: "text-muted-foreground",
  };
</script>

<p class={cn("text-body leading-snug [text-wrap:pretty]", className)} data-testid="verdict" data-tone={verdict.lead.tone}>
  <span class={cn("font-medium", TONE[verdict.lead.tone])} data-testid="verdict-lead">
    <!-- The glyph sits in the text run, at the text's cap height, so it scales with it. -->
    {#if verdict.lead.tone === "ok"}<Check class="mb-0.5 mr-1 inline-block h-[1em] w-[1em] text-success" aria-hidden="true" />
    {:else if verdict.lead.tone === "danger"}<TriangleAlert class="mb-0.5 mr-1 inline-block h-[1em] w-[1em]" aria-hidden="true" />
    {:else if verdict.lead.tone === "warning"}<CircleAlert class="mb-0.5 mr-1 inline-block h-[1em] w-[1em]" aria-hidden="true" />{/if}{verdict.lead.text}</span>{#each verdict.parts as part, i (i)}<span class={cn(compact && "max-sm:hidden")} data-testid="verdict-part"><span class="text-muted-foreground" aria-hidden="true">{" · "}</span><span class="sr-only">; </span>{#if part.href}<a href={resolve(part.href.slice(1))} class={cn("rounded underline-offset-2 outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-ring", TONE[part.tone], part.tone !== "muted" && "font-medium")}>{part.text}</a>{:else}<span class={cn(TONE[part.tone], part.tone !== "muted" && "font-medium")}>{part.text}</span>{/if}</span>{/each}
</p>
