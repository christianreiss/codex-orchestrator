<script lang="ts">
  /**
   * Something the chat wants to do with the user's authority: what, the exact text, one button and Decline.
   * The server decides what a click means; a second click or a second tab only shows what it answered. The
   * confirm button is never focused by itself and no key is bound to it.
   */
  import LoaderCircle from "@lucide/svelte/icons/loader-circle";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { tick } from "svelte";
  import ChangeCard from "#lib/components/chatty/ChangeCard.svelte";
  import { StatusDot } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { chatApi, chatKeys, type Action } from "#lib/api/chat.ts";
  import { actionLine, latestAction } from "#lib/chat/actions.ts";
  import { folded } from "#lib/chat/agents.ts";
  import { decisions } from "./state.svelte.ts";

  /** `compact`: in the talk view, where it stands among little else. */
  let { action, compact = false }: { action: Action; compact?: boolean } = $props();
  const qc = useQueryClient();
  const shown = $derived(latestAction(action, decisions[action.id]));
  const line = $derived(actionLine(shown));
  const short = $derived(folded(shown.text, 400));
  let all = $state(false);
  let deciding = $state<boolean | null>(null);
  let problem = $state("");
  let section = $state<HTMLElement>();

  /** A change of the fleet looks like Chatty's. */
  const cardState = $derived(
    shown.state === "pending" ? "pending" : shown.state === "running" ? "approved" : shown.state === "done" ? "applied" : shown.state === "declined" ? "rejected"
    : shown.state === "expired" ? "closed" : shown.result?.startsWith("Outcome unknown") ? "unknown" : "refused",
  );

  async function decide(approve: boolean, confirmText?: string) {
    if (deciding !== null) return;
    deciding = approve;
    problem = "";
    // The buttons go once it is decided: whoever stood on one stays on the card.
    const inside = section?.contains(document.activeElement) ?? false;
    try {
      decisions[action.id] = await chatApi.decide(action.id, approve, confirmText);
    } catch (cause) {
      problem = `Not decided: ${cause instanceof Error ? cause.message : "the server refused"}`;
    }
    await qc.invalidateQueries({ queryKey: chatKeys.all });
    deciding = null;
    await tick();
    if (inside && line) section?.focus();
  }
</script>

{#if shown.change}
<div data-action={action.id} tabindex="-1" class={["min-w-0 rounded-xl outline-hidden focus-visible:ring-2 focus-visible:ring-ring", compact ? "w-full shrink-0 text-left" : "my-3"]}>
  <ChangeCard domId={`change-${action.id}`} preview={shown.change} {cardState} heading={compact ? "h2" : "h3"} who="the chat" busy={deciding !== null} error={problem || null} withNote={false}
    summary={shown.result ? [shown.result] : []} footnote={`Iris carries this out with your rights.`} onConfirm={(typed) => void decide(true, typed)} onReject={() => void decide(false)} />
</div>
{:else}
<section bind:this={section} tabindex="-1" aria-label={shown.title} data-action={action.id} class={["min-w-0 rounded-xl border text-body outline-hidden focus-visible:ring-2 focus-visible:ring-ring", compact ? "w-full shrink-0 p-3 text-left" : "my-3 p-4"]}>
  {#if !line}<p class="mb-1 flex items-center gap-1.5 text-body-sm font-medium text-warning"><StatusDot state="attention" />Needs your OK</p>{/if}
  <!-- In the talk view no heading stands between the page's first and this one. -->
  <svelte:element this={compact ? "h2" : "h3"} class="break-words text-h2">{shown.title}</svelte:element>
  {#if shown.detail.length}
    <dl class="mt-2 grid min-w-0 grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1 text-body-sm">
      {#each shown.detail as row (row.label)}<dt class="text-muted-foreground">{row.label}</dt><dd class="break-words">{row.value}</dd>{/each}
    </dl>
  {/if}
  {#if shown.text}
    <div class="mt-3 rounded-lg bg-muted px-3 py-2">
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -- a box that scrolls must be reachable by keyboard -->
      <p class={["whitespace-pre-wrap text-body-sm [overflow-wrap:anywhere]", short && all && "max-h-72 overflow-y-auto rounded-sm outline-hidden focus-visible:ring-2 focus-visible:ring-ring"]} tabindex={short && all ? 0 : undefined} role={short && all ? "region" : undefined} aria-label={short && all ? "Full text" : undefined}>{short && !all ? short : shown.text}</p>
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
{/if}
