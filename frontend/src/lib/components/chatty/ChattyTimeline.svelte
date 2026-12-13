<script lang="ts">
  /**
   * The turns of one Chatty conversation: the operator's requests and, per run,
   * one Chatty message with its activity, change cards, receipts, notices and
   * answer. The panel renders the live conversation with it; the Chatty page
   * renders an archived one read-only (no sending, retrying or deciding; a
   * card that was still open shows as closed because no request is active).
   */
  import type { ChattyActive, ChattyEvent } from "#lib/api/chatty.ts";
  import { engineLabel, isEngine } from "#lib/constants/engines.ts";
  import MessageFrame from "#lib/components/portal/MessageFrame.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { latestAnswerId } from "./elements";
  import { cardStateOf, isLive, phaseOf, previewOf, retryText, timeline, turnMeta, turns } from "./presentation";
  import type { ProposalCards } from "./proposals.svelte";
  import ChattyMascot from "./ChattyMascot.svelte";
  import ChattyMessage from "./ChattyMessage.svelte";
  import ActivityRun from "./ActivityRun.svelte";
  import ChangeCard from "./ChangeCard.svelte";
  import RotateCcw from "@lucide/svelte/icons/rotate-ccw";
  import Square from "@lucide/svelte/icons/square";
  import Undo2 from "@lucide/svelte/icons/undo-2";
  import { TONE_ICON } from "./tones";

  const Check = TONE_ICON.success, WarningIcon = TONE_ICON.warning, DangerIcon = TONE_ICON.danger;

  type CardDraft = { typed: string; note: string; declining: boolean };
  type Props = {
    events: ChattyEvent[];
    active: ChattyActive | null;
    canSend: boolean;
    clock: number;
    proposals: ProposalCards;
    readOnly?: boolean;
    cardDrafts?: Record<string, CardDraft>;
    decisions?: Record<string, { busy?: boolean; error?: string }>;
    onSend?: (text: string) => void;
    onRetry?: (eventId: number) => void;
    onOther?: () => void;
    onDecide?: (id: string, approve: boolean, confirmText?: string, note?: string) => void;
    onNavigate: (event: MouseEvent, path: string) => void;
  };
  let {
    events, active, canSend, clock, proposals, readOnly = false, cardDrafts = $bindable({}), decisions = {},
    onSend = () => {}, onRetry = () => {}, onOther = () => {}, onDecide = () => {}, onNavigate,
  }: Props = $props();

  const live = $derived(readOnly ? null : active);
  const phase = $derived(phaseOf(live));
  const items = $derived(timeline(events));
  const chatTurns = $derived(turns(items));
  const latestAnswer = $derived(readOnly ? null : latestAnswerId(events));
  const sendable = $derived(canSend && !readOnly);
</script>

{#each chatTurns as turn (turn.key)}
  {#if turn.type === "user"}
    <ChattyMessage event={turn.item.event} latest={false} asking={false} canSend={sendable} {clock} retryable={false} {proposals} {readOnly}
      onSend={(text) => onSend(text)} onRetry={() => {}} onOther={() => onOther()} {onNavigate} />
  {:else}
    {@const info = turnMeta(turn, events)}
    {@const changed = turn.items.some((i) => i.type === "action" && ["applied", "unknown"].includes(cardStateOf(i.event, i.results, live)))}
    <MessageFrame id={`chatty-${turn.key}`} name="Chatty" createdAt={info.createdAt} class="my-3 max-w-none">
      {#snippet lead()}<ChattyMascot size={20} />{/snippet}
      {#snippet meta()}{#if info.engine && isEngine(info.engine)}<span class="ml-2 text-caption font-normal text-muted-foreground" title={info.fallback ? "The engine you chose was unavailable, so another one answered." : undefined}>{engineLabel(info.engine)}{info.fallback ? " · fallback" : ""}</span>{/if}{/snippet}
      {#each turn.items as item (item.key)}
        {#if item.type === "message"}
          {@const event = item.event}
          <ChattyMessage {event} latest={event.id === latestAnswer} asking={!readOnly && event.kind === "question" && live?.id === event.runId && phase === "waiting_input"}
            canSend={sendable} {clock} {proposals} {readOnly} retryable={!readOnly && !changed && !!retryText(events, event.id)} onSend={(text) => onSend(text)} onRetry={() => onRetry(event.id)}
            onOther={() => onOther()} {onNavigate} />
        {:else if item.type === "activity"}
          <ActivityRun steps={item.steps} live={item === items.at(-1) && isLive(item.runId, live)} {phase} />
        {:else if item.type === "action"}
          {@const body = item.event.body}
          {@const cardState = cardStateOf(item.event, item.results, live)}
          {@const receipt = item.results.at(-1)?.body}
          <ChangeCard domId={`chatty-action-${body.id}`} bind:draftInputs={cardDrafts[body.id ?? ""]} preview={previewOf(item.event)} {cardState} expiresAt={body.expires_at ?? null} now={clock}
            busy={!!decisions[body.id ?? ""]?.busy} error={decisions[body.id ?? ""]?.error ?? null}
            summary={receipt?.summary ?? (receipt?.text ? [receipt.text] : [])} note={receipt?.note ?? null} receiptAt={item.results.at(-1)?.createdAt ?? null}
            footnote="Runs with your permissions. Chatty records a receipt."
            technical={{ request: body.arguments ?? null, changed_fields: body.before ?? null }}
            onConfirm={(text) => onDecide(body.id!, true, text)} onReject={(note) => onDecide(body.id!, false, "", note)}
            {onNavigate} />
        {:else if item.type === "result"}
          {@const body = item.event.body}
          <p class="my-2 flex items-start gap-2 text-body-sm {body.status === 'succeeded' ? 'text-success' : body.status === 'rejected' ? 'text-muted-foreground' : 'text-warning'}">
            {#if body.status === "succeeded"}<Check size={16} class="mt-0.5 shrink-0" aria-hidden="true" />{:else if body.status === "rejected"}<Undo2 size={16} class="mt-0.5 shrink-0" aria-hidden="true" />{:else}<WarningIcon size={16} class="mt-0.5 shrink-0" aria-hidden="true" />{/if}
            <span class="min-w-0 break-words">{(body.summary ?? []).join(" ") || (body.status === "succeeded" ? "A change was applied." : body.status === "rejected" ? "A change was not carried out." : body.text || "A change did not complete.")}</span>
          </p>
        {:else}
          <p class="my-2 flex items-start gap-2 text-body-sm {item.tone === 'destructive' ? 'text-destructive' : item.tone === 'warning' ? 'text-warning' : 'text-muted-foreground'}">
            {#if item.tone === "muted"}<Square size={16} fill="currentColor" class="mt-0.5 shrink-0" aria-hidden="true" />{:else if item.tone === "destructive"}<DangerIcon size={16} class="mt-0.5 shrink-0" aria-hidden="true" />{:else}<WarningIcon size={16} class="mt-0.5 shrink-0" aria-hidden="true" />{/if}
            <span class="min-w-0 break-words">{item.text}</span>
          </p>
          {#if !readOnly && item.tone !== "muted" && !changed && turn === chatTurns.at(-1) && retryText(events, item.event.id)}
            <Button variant="outline" size="sm" class="chatty-element mb-2" disabled={!canSend} onclick={() => onRetry(item.event.id)}><RotateCcw size={14} aria-hidden="true" />Try again</Button>
          {/if}
        {/if}
      {/each}
    </MessageFrame>
  {/if}
{/each}
