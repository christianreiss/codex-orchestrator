<script lang="ts">
  import type { Snippet } from "svelte";
  import Timestamp from "#lib/components/page/Timestamp.svelte";
  import AttachmentList from "#lib/components/portal/AttachmentList.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import type { AgentSessionRow } from "#lib/api/agentSessions.ts";

  /**
   * The decision bar over the composer while the agent waits on the operator
   * (PLAN §1.1). It replaces AttentionCard. Attention tone, never the
   * operator's own muted background, and never called "Your answer".
   *
   * A viewer without transcript access gets `pending_prompt: null` and a
   * reduced `needs_operator`; the bar then states that a question is open
   * without its text.
   */
  type Props = {
    agent: AgentSessionRow;
    /** Answers go through now (sendability Now, or Wakes for a daemon). */
    canAnswer: boolean;
    /** Typed text is taken even though the choices wait (a busy agent). */
    canType?: boolean;
    /** Why an answer cannot be sent now; shown when `canAnswer` is false. */
    answerReason: string;
    /** The account may answer at all (agent_portal.manage and transcript access). */
    canAct: boolean;
    busy?: boolean;
    onchoice: (value: string) => void;
    /** Focus the composer for a typed answer (or a reply to an attention notice). */
    ontype: () => void;
    /** "Dismiss" of a terminal-approval notice; absent without manage rights. */
    ondismiss?: (cursor: number) => Promise<void>;
    /** "Approve plan" of an open plan-mode daemon session; the bar shows it also without a question. */
    plan?: Snippet;
  };
  let { agent, canAnswer, canType = false, answerReason, canAct, busy = false, onchoice, ontype, ondismiss, plan }: Props = $props();

  const prompt = $derived(agent.pending_prompt);
  const needs = $derived((agent as { needs_operator?: { kind?: string } | null }).needs_operator ?? null);
  const attention = $derived(agent.attention?.severity ? null : agent.attention);
  const attentionText = $derived(attention?.summary ?? null);
  /**
   * Claude waits for its tool call to be approved or denied in the terminal on
   * the host. A reply cannot do that, so the bar says where to act instead.
   */
  const approvalWait = $derived(attention?.wait_reason === "approval");
  const dismissCursor = $derived(approvalWait && canAct && ondismiss ? attention?.cursor : undefined);
  let dismissing = $state(false);
  let dismissError = $state("");
  // A newer notice, or another conversation, starts clean.
  $effect(() => {
    dismissCursor;
    dismissing = false;
    dismissError = "";
  });
  async function dismiss(cursor: number) {
    dismissing = true;
    dismissError = "";
    try {
      await ondismiss?.(cursor);
    } catch (error) {
      dismissError = `Could not dismiss: ${error instanceof Error ? error.message : "the request failed"}`;
    } finally {
      dismissing = false;
    }
  }
  /** A question the server reports but whose text this account may not read. */
  const hiddenQuestion = $derived(!prompt && needs?.kind === "question");
  const choices = $derived(prompt?.choices?.length ? prompt.choices : (prompt?.options ?? []).map((value) => ({ label: value, value })));
  const enabled = $derived(canAct && canAnswer && !busy);
  const typeEnabled = $derived(canAct && (canAnswer || canType) && !busy);
  const heading = $derived(prompt || hiddenQuestion ? "Question" : attentionText || approvalWait ? "Needs attention" : "Plan");

  let expanded = $state(false);
  let clamped = $state(false);
  let questionEl = $state<HTMLParagraphElement | null>(null);
  $effect(() => {
    prompt?.question;
    expanded = false;
  });
  $effect(() => {
    if (!questionEl || expanded) return;
    prompt?.question;
    clamped = questionEl.scrollHeight > questionEl.clientHeight + 1;
  });
</script>

{#if prompt || hiddenQuestion || attentionText || approvalWait || plan}
  <section aria-label={heading} class="max-h-[50%] shrink-0 overflow-y-auto border-t border-warning/30 bg-warning-muted px-4 py-3 text-warning-muted-foreground">
    <div class="mx-auto max-w-[75ch]">
      {#if attentionText || approvalWait}
        <p class="text-caption font-semibold">Needs attention</p>
        {#if attentionText}<p class="mt-1 whitespace-pre-wrap break-words text-body-sm text-foreground">{attentionText}</p>{/if}
        {#if approvalWait}
          <p class="mt-1 text-body-sm text-foreground">Approve or deny in the terminal on {agent.host}.</p>
          {#if attention?.since}<p class="mt-1 text-caption">Raised <Timestamp value={attention.since} live />.</p>{/if}
          {#if dismissCursor !== undefined}
            <p class="mt-1 text-caption">Nothing waiting there? Dismiss. If this notice was stuck, update cxx and restart the session, or new approvals stay unreported.</p>
            <Button variant="outline" size="sm" class="mt-2 pointer-coarse:min-h-11" disabled={dismissing} onclick={() => dismiss(dismissCursor)}>{dismissing ? "Dismissing…" : "Dismiss"}</Button>
            {#if dismissError}<p class="mt-2 text-caption font-semibold">{dismissError}</p>{/if}
          {/if}
        {:else if canAct && !prompt}<Button variant="outline" size="sm" class="mt-2 pointer-coarse:min-h-11" onclick={ontype}>Reply</Button>{/if}
      {/if}
      {#if prompt}
        <p class="text-caption font-semibold {attentionText || approvalWait ? 'mt-3' : ''}">Question</p>
        <p bind:this={questionEl} class="mt-1 whitespace-pre-wrap break-words text-body-sm text-foreground {expanded ? '' : 'line-clamp-2'}">{prompt.question}</p>
        {#if clamped || expanded}
          <button type="button" class="mt-1 min-h-8 text-caption underline underline-offset-4 pointer-coarse:min-h-11" aria-expanded={expanded} onclick={() => (expanded = !expanded)}>{expanded ? "Show less" : "Show the whole question"}</button>
        {/if}
        {#if prompt.attachments?.length}<AttachmentList session={agent.id} ids={prompt.attachments} />{/if}
        {#if canAct}
          <div class="mt-2 flex flex-col gap-2 sm:flex-row sm:flex-wrap">
            {#if prompt.answer_mode !== "text"}
              {#each choices as choice (choice.value)}
                <Button variant="outline" class="h-auto min-h-9 justify-start whitespace-normal bg-background text-left pointer-coarse:min-h-11" disabled={!enabled} onclick={() => onchoice(choice.value)}>{choice.label}</Button>
              {/each}
            {/if}
            {#if prompt.answer_mode !== "buttons"}
              <Button variant="ghost" class="min-h-9 justify-start pointer-coarse:min-h-11" disabled={!typeEnabled} onclick={ontype}>Type answer</Button>
            {/if}
            {#if plan}{@render plan()}{/if}
          </div>
          {#if !canAnswer && answerReason}<p class="mt-2 text-caption">{canType ? "Choices wait until the agent is ready; typed text goes through now." : answerReason}</p>{/if}
        {/if}
      {:else if hiddenQuestion}
        <p class="text-caption font-semibold">Question</p>
        <p class="mt-1 text-body-sm text-foreground">The agent is waiting for an answer. Reading the question needs transcript access.</p>
      {/if}
      {#if plan && (!prompt || !canAct)}
        <p class="text-caption font-semibold {prompt || hiddenQuestion || attentionText ? 'mt-3' : ''}">Plan</p>
        <p class="mt-1 text-body-sm text-foreground">The agent proposes a plan and changes nothing until you approve it. Approving switches it to the host's normal permissions and tells it to execute the plan.</p>
        <div class="mt-2 flex flex-wrap gap-2">{@render plan()}</div>
      {/if}
    </div>
  </section>
{/if}
