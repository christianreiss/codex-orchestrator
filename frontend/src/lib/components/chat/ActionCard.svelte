<script lang="ts">
  /**
   * Something the chat wants to do with the user's authority: what, the exact text, one button and Decline.
   * The server decides what a click means; a second click or a second tab only shows what it answered. The
   * confirm button is never focused by itself and no key is bound to it.
   */
  import LoaderCircle from "@lucide/svelte/icons/loader-circle";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { tick } from "svelte";
  import { StatusDot } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { chatApi, chatKeys, type Action } from "#lib/api/chat.ts";
  import { actionLine, latestAction } from "#lib/chat/actions.ts";
  import { folded } from "#lib/chat/agents.ts";
  import { decisions } from "./state.svelte.ts";

  let { action }: { action: Action } = $props();
  const qc = useQueryClient();
  const shown = $derived(latestAction(action, decisions[action.id]));
  const line = $derived(actionLine(shown));
  const short = $derived(folded(shown.text, 400));
  let all = $state(false);
  let deciding = $state<boolean | null>(null);
  let problem = $state("");
  let section = $state<HTMLElement>();

  async function decide(approve: boolean) {
    if (deciding !== null) return;
    deciding = approve;
    problem = "";
    // The buttons go once it is decided: whoever stood on one stays on the card.
    const inside = section?.contains(document.activeElement) ?? false;
    try {
      decisions[action.id] = await chatApi.decide(action.id, approve);
    } catch (cause) {
      problem = `Not decided: ${cause instanceof Error ? cause.message : "the server refused"}`;
    }
    await qc.invalidateQueries({ queryKey: chatKeys.all });
    deciding = null;
    await tick();
    if (inside && line) section?.focus();
  }
</script>

<section bind:this={section} tabindex="-1" aria-label={shown.title} class="my-3 min-w-0 rounded-xl border p-4 text-body outline-hidden focus-visible:ring-2 focus-visible:ring-ring">
  {#if !line}<p class="mb-1 flex items-center gap-1.5 text-body-sm font-medium text-warning"><StatusDot state="attention" />Needs your OK</p>{/if}
  <h3 class="break-words text-h2">{shown.title}</h3>
  {#if shown.detail.length}
    <dl class="mt-2 grid min-w-0 grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1 text-body-sm">
      {#each shown.detail as row (row.label)}<dt class="text-muted-foreground">{row.label}</dt><dd class="break-words">{row.value}</dd>{/each}
    </dl>
  {/if}
  {#if shown.text}
    <div class="mt-3 rounded-lg bg-muted px-3 py-2">
      <p class="whitespace-pre-wrap text-body-sm [overflow-wrap:anywhere]">{short && !all ? short : shown.text}</p>
      {#if short}<button type="button" class="link min-h-6 text-body-sm pointer-coarse:min-h-11" aria-expanded={all} onclick={() => (all = !all)}>{all ? "Show less" : "Show all"}</button>{/if}
    </div>
  {/if}
  <div aria-live="polite">
    {#if line}
      <p class={["mt-3 flex items-center gap-2 text-body-sm font-medium", shown.state === "failed" ? "text-destructive" : "text-muted-foreground"]}>
        {#if shown.state === "running"}<LoaderCircle class="h-4 w-4 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />{/if}{line}
      </p>
      {#if shown.result}<p class="mt-0.5 break-words text-body-sm">{shown.result}</p>{/if}
    {/if}
  </div>
  {#if !line}
    <div class="mt-3 flex flex-wrap gap-2">
      <Button type="button" class="h-auto max-w-full pointer-coarse:min-h-11" disabled={deciding !== null} onclick={() => void decide(true)}>
        {#if deciding === true}<LoaderCircle class="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />{/if}{shown.confirm}
      </Button>
      <Button type="button" variant="ghost" class="pointer-coarse:min-h-11" disabled={deciding !== null} onclick={() => void decide(false)}>Decline</Button>
    </div>
  {/if}
  {#if problem}<p class="mt-2 text-body-sm text-destructive" role="alert">{problem}</p>{/if}
</section>
