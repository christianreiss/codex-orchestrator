<script lang="ts">
  /**
   * What the agent waits for, as one card directly above the composer (AGT-5): its question with the answers as
   * buttons, a notice it raised, an approval only its terminal can give, or a plan. A viewer without transcript
   * access learns that a question is open, not its text.
   */
  import type { Snippet } from "svelte";
  import { fly } from "svelte/transition";
  import InfoIcon from "@lucide/svelte/icons/info";
  import StatusDot from "#lib/components/page/StatusDot.svelte";
  import Timestamp from "#lib/components/page/Timestamp.svelte";
  import AttachmentList from "#lib/components/portal/AttachmentList.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { InfoTip } from "#lib/components/ui/tooltip/index.ts";
  import type { AgentSessionRow } from "#lib/api/agentSessions.ts";
  import { motionMs } from "#lib/utils/motion.ts";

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
    /** Focus the composer for a reply to an attention notice. */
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
  /** The composer right below takes a typed answer too; a button for it would read as one more choice. */
  const typed = $derived(prompt?.answer_mode !== "buttons");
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

{#snippet head(title: string, since?: string | null)}
  <p class="flex items-center gap-2 text-body-sm"><StatusDot state="attention" /><span class="font-medium">{title}</span>{#if since}<Timestamp value={since} live class="ml-auto text-caption font-normal text-muted-foreground" />{/if}</p>
{/snippet}

{#if prompt || hiddenQuestion || attentionText || approvalWait || plan}
  <section aria-label={heading} class="max-h-[50%] shrink-0 overflow-y-auto px-[min(1rem,5vw)] pt-2 sm:px-6" in:fly={{ y: 8, duration: motionMs(200) }}>
    <div class="mx-auto flex max-w-[75ch] flex-col gap-4 rounded-xl border bg-card px-4 py-3">
      {#if attentionText || approvalWait}
        <div>
          {@render head("Needs attention")}
          {#if attentionText}<p class="mt-1.5 whitespace-pre-wrap break-words text-body-lg">{attentionText}</p>{/if}
          {#if approvalWait}
            <p class="mt-1 text-body text-muted-foreground">Approve or deny in the terminal on {agent.host}.{#if attention?.since}{" "}Raised <Timestamp value={attention.since} live />.{/if}</p>
            {#if dismissCursor !== undefined}
              <div class="mt-3 flex items-center gap-1">
                <Button variant="outline" class="pointer-coarse:min-h-11" disabled={dismissing} onclick={() => dismiss(dismissCursor)}>{dismissing ? "Dismissing…" : "Dismiss"}</Button>
                <InfoTip label="When to dismiss" class="min-h-9 min-w-9 justify-center text-muted-foreground"><InfoIcon class="h-4 w-4" aria-hidden="true" />{#snippet content()}Dismiss it when nothing waits in that terminal. If the notice was stuck, update cxx and restart the session, or new approvals stay unreported.{/snippet}</InfoTip>
              </div>
              {#if dismissError}<p class="mt-2 text-body-sm text-destructive">{dismissError}</p>{/if}
            {/if}
          {:else if canAct && !prompt}<Button variant="outline" class="mt-3 pointer-coarse:min-h-11" onclick={ontype}>Reply</Button>{/if}
        </div>
      {/if}
      {#if prompt}
        <div>
          {@render head("Question", prompt.created_at)}
          <p bind:this={questionEl} class="mt-1.5 whitespace-pre-wrap break-words text-body-lg {expanded ? '' : 'line-clamp-3'}">{prompt.question}</p>
          {#if clamped || expanded}<button type="button" class="link mt-1 min-h-6 text-body-sm" aria-expanded={expanded} onclick={() => (expanded = !expanded)}>{expanded ? "Show less" : "Show the whole question"}</button>{/if}
          {#if prompt.attachments?.length}<AttachmentList session={agent.id} ids={prompt.attachments} />{/if}
          {#if canAct}
            <div class="mt-3 flex flex-wrap gap-2">
              {#if prompt.answer_mode !== "text"}
                {#each choices as choice (choice.value)}
                  <Button variant="outline" class="h-auto min-h-9 justify-start whitespace-normal py-1.5 text-left pointer-coarse:min-h-11" disabled={!enabled} onclick={() => onchoice(choice.value)}>{choice.label}</Button>
                {/each}
              {/if}
              {#if plan}{@render plan()}{/if}
            </div>
            {#if !canAnswer && answerReason}<p class="mt-2 text-body-sm text-muted-foreground">{canType ? "Choices wait until the agent is ready; typed text goes through now." : answerReason}</p>
            {:else if typed}<p class="mt-2 text-body-sm text-muted-foreground">{prompt.answer_mode === "text" || !choices.length ? "Type your answer below." : "Or type your own answer below."}</p>{/if}
          {/if}
        </div>
      {:else if hiddenQuestion}
        <div>{@render head("Question")}<p class="mt-1.5 text-body">The agent waits for an answer. Reading the question needs transcript access.</p></div>
      {/if}
      {#if plan && (!prompt || !canAct)}
        <div>
          {@render head("Plan")}
          <p class="mt-1.5 text-body">The agent changes nothing until you approve it. Approving gives it the host's normal permissions and starts the work.</p>
          <div class="mt-3 flex flex-wrap gap-2">{@render plan()}</div>
        </div>
      {/if}
    </div>
  </section>
{/if}
