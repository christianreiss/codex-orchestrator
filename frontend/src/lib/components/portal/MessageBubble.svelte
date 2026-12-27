<script lang="ts">
  /**
   * One message of a direct chat with what belongs to it: the quote it answers, its files, how far an own
   * message got, and "Got it" or "Mark resolved" on an important one.
   */
  import type { Engine, EventRow } from "#lib/portal/types.ts";
  import EngineAvatar from "./EngineAvatar.svelte";
  import { eventText } from "#lib/portal/grouping.ts";
  import DeliveryLine from "#lib/components/agents/DeliveryLine.svelte";
  import { alwaysLabelled, type DeliveryStatus } from "#lib/agents/delivery.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import StatusDot from "#lib/components/page/StatusDot.svelte";
  import AttachmentList from "./AttachmentList.svelte";
  import MessageFrame from "./MessageFrame.svelte";
  import MessageContent from "./MessageContent.svelte";
  import MessageActions from "./MessageActions.svelte";
  import ReplyQuote from "./ReplyQuote.svelte";

  let {
    event,
    role,
    delivery = null,
    latest = false,
    now = Date.now(),
    onwithdraw,
    session,
    onreply,
    onresolve,
    highlight = null,
    onacknowledge,
    first = true,
    last = true,
    agentName, replyName, replyText, onjump, questionText, onquestion, engine,
  }: {
    /** The agent's engine, for the avatar beside its messages. */
    engine?: Engine;
    event: EventRow;
    role: "you" | "agent";
    /** The delivery of an own message; null for agent messages or when unknown. */
    delivery?: DeliveryStatus | null;
    now?: number;
    /** The newest own message shows its delivery word. */
    latest?: boolean;
    onwithdraw?: () => Promise<void>;
    session?: string;
    onreply?: (cursor:number)=>void;
    /** "Mark resolved" on a notice that is still open; absent once resolved or without manage rights. */
    onresolve?: () => Promise<void>;
    /** An important message: `open` stays on amber until the operator acknowledges it, `settled` only says the word. */
    highlight?: "open" | "settled" | null;
    /** "Got it" on an open important message; absent without manage rights. */
    onacknowledge?: () => Promise<void>;
    /** The ends of a group of messages by the same author. */
    first?: boolean;
    last?: boolean;
    agentName: string; replyName?: string; replyText?: string; onjump?: () => void;
    /** The question an own message answered (its `prompt_id`), when that question is loaded. */
    questionText?: string; onquestion?: () => void;
  } = $props();

  let acknowledging = $state(false);
  let acknowledged = $state(false);
  let acknowledgeError = $state("");
  const marked = $derived(acknowledged && highlight === "open" ? "settled" : highlight);
  async function acknowledge() {
    if (!onacknowledge || acknowledging) return;
    acknowledging = true;
    acknowledgeError = "";
    try {
      await onacknowledge();
      acknowledged = true;
      // The button goes away; keep the keyboard on this message.
      document.getElementById(`session-event-${event.cursor}`)?.focus({ preventScroll: true });
    } catch {
      acknowledgeError = "Could not save that. Try again.";
    } finally {
      acknowledging = false;
    }
  }
  let resolving = $state(false);
  let resolveError = $state("");
  async function resolve() {
    if (!onresolve || resolving) return;
    resolving = true;
    resolveError = "";
    try {
      await onresolve();
    } catch {
      resolveError = "Could not mark it resolved. Try again.";
    } finally {
      resolving = false;
    }
  }
  /** The newest own message and every failure say their delivery in words; older ones carry a quiet glyph. */
  const worded = $derived(delivery !== null && (latest || alwaysLabelled(delivery.kind)));
</script>

{#snippet avatar()}{#if engine}<EngineAvatar {engine} size="xs" logo />{/if}{/snippet}
{#snippet deliveryLine()}{#if delivery}<DeliveryLine {delivery} {agentName} {now} {latest} {onwithdraw} />{/if}{/snippet}
{#snippet footer()}
  {#if onacknowledge && marked === "open"}<Button variant="outline" size="sm" class="mt-2 pointer-coarse:min-h-11" disabled={acknowledging} onclick={acknowledge}>{acknowledging ? "Saving…" : "Got it"}</Button>{/if}
  {#if onresolve}<Button variant="outline" size="sm" class="mt-2 pointer-coarse:min-h-11" disabled={resolving} onclick={resolve}>{resolving ? "Resolving…" : "Mark resolved"}</Button>{/if}
  {#if acknowledgeError || resolveError}<span role="alert" class="text-destructive">{acknowledgeError || resolveError}</span>{/if}
  {#if worded}{@render deliveryLine()}{/if}
{/snippet}
{#snippet tools()}<MessageActions text={eventText(event)} createdAt={event.created_at} onreply={onreply ? () => onreply?.(event.cursor) : undefined} />{/snippet}

<MessageFrame chat {first} {last} mine={role === "you"} lead={role === "agent" && engine ? avatar : undefined} important={marked === "open"}
  id={`session-event-${event.cursor}`} name={role === "you" ? "You" : agentName} createdAt={event.created_at} {tools}
  sign={delivery && !worded ? deliveryLine : undefined}
  actions={worded || onresolve || (onacknowledge && marked === "open") || acknowledgeError || resolveError ? footer : undefined}>
  {#if marked === "open"}<p class="mb-1 flex items-center gap-2 text-body-sm font-medium text-warning"><StatusDot state="attention" />Important</p>
  {:else if marked}<p class="text-caption text-muted-foreground">Important</p>{/if}
  {#if event.payload.reply_to}<ReplyQuote name={replyName} text={replyText} {onjump} />
  {:else if role === "you" && typeof event.payload.prompt_id === "string"}<ReplyQuote label="Answer to the question" missing="Answer to an earlier question · Load earlier history to see it." text={questionText} onjump={onquestion} />{/if}
  <MessageContent size="inherit" text={eventText(event)} markdown={role === "agent"} />
  {#if session && Array.isArray(event.payload.attachments)}<AttachmentList {session} ids={event.payload.attachments as string[]} />{/if}
</MessageFrame>
