<script lang="ts">
  /** A research while it goes and after: its title, one line for where it stands, and its questions. No percent. */
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  import { StatusDot } from "#lib/components/page/index.ts";
  import type { ResearchPart } from "#lib/api/chat.ts";
  import { questionLine, researchLine } from "#lib/chat/parts.ts";
  import { cn } from "#lib/utils/cn.ts";

  let { research, running }: { research: ResearchPart; running: boolean } = $props();
  const going = $derived(running && research.state !== "done" && research.state !== "failed");
  const line = $derived(researchLine(research, running));
  /** Folded once it is done, unless the reader says otherwise. */
  let chosen = $state<boolean | null>(null);
  const open = $derived(chosen ?? research.state !== "done");
</script>

<section class="my-2 min-w-0 rounded-xl border text-body" aria-label={`Research: ${research.title || "planning"}`}>
  <button type="button" class="flex min-h-14 w-full min-w-0 items-center gap-3 rounded-xl px-4 py-2 text-left outline-hidden transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring" aria-expanded={open} disabled={!research.questions.length} onclick={() => (chosen = !open)}>
    {#if going}<span class="live-dot shrink-0" aria-hidden="true"></span>{/if}
    <span class="min-w-0 flex-1">
      <span class="block truncate font-semibold">{research.title || "Research"}</span>
      <span class={cn("block text-caption", line === "Did not finish" ? "text-destructive" : "text-muted-foreground")}>{line}</span>
    </span>
    {#if research.questions.length}<ChevronRight class={cn("h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-operator", open && "rotate-90")} aria-hidden="true" />{/if}
  </button>
  {#if open && research.questions.length}
    <ul class="space-y-1.5 border-t px-4 py-3">
      {#each research.questions as question, i (i)}
        {@const state = question.state === "running" && !going ? "failed" : question.state}
        <li class="flex min-w-0 items-baseline gap-2.5">
          <span class="shrink-0"><StatusDot state={state === "running" ? "working" : state === "done" ? "on" : state === "failed" ? "failed" : "off"} /></span>
          <span class="min-w-0"><span class="block break-words text-body-sm">{question.question}</span><span class="block text-caption text-muted-foreground"><span class="sr-only">{state === "running" ? "searching, " : state === "done" ? "done, " : ""}</span>{questionLine(question)}</span></span>
        </li>
      {/each}
    </ul>
  {/if}
  {#if going}<p class="border-t px-4 py-2 text-body-sm text-muted-foreground">It goes on when you close this page.</p>{/if}
</section>
