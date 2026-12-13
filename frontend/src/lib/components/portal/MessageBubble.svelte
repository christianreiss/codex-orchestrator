<script lang="ts">
  import type { EventRow } from "#lib/portal/types.ts";
  import { eventText } from "#lib/portal/grouping.ts";
  import DeliveryLine from "#lib/components/agents/DeliveryLine.svelte";
  import type { DeliveryStatus } from "#lib/agents/delivery.ts";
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
    agentName, replyName, replyText, onjump, questionText, onquestion,
  }: {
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
    agentName: string; replyName?: string; replyText?: string; onjump?: () => void;
    /** The question an own message answered (its `prompt_id`), when that question is loaded. */
    questionText?: string; onquestion?: () => void;
  } = $props();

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
</script>

<MessageFrame important={event.payload.important === true || !!event.payload.severity} id={`session-event-${event.cursor}`} name={role === "you" ? "You" : agentName} createdAt={event.created_at} operator={role === "you"}>
  {#if event.payload.reply_to}<ReplyQuote name={replyName} text={replyText} onjump={onjump} />
  {:else if role === "you" && typeof event.payload.prompt_id === "string"}<ReplyQuote label="Answer to the question" missing="Answer to an earlier question · Load earlier history to see it." text={questionText} onjump={onquestion} />{/if}
  <MessageContent text={eventText(event)} markdown={role === "agent"} />
  {#if session && Array.isArray(event.payload.attachments)}<AttachmentList {session} ids={event.payload.attachments as string[]} />{/if}
  {#snippet actions()}
    {#if onresolve}<button type="button" class="min-h-8 underline-offset-4 hover:underline disabled:opacity-60 pointer-coarse:min-h-11" disabled={resolving} onclick={resolve}>{resolving ? "Resolving…" : "Mark resolved"}</button>{/if}
    {#if resolveError}<span role="alert" class="text-destructive">{resolveError}</span>{/if}
    {#if onreply}<button type="button" class="min-h-8 underline-offset-4 hover:underline pointer-coarse:min-h-11" onclick={() => onreply?.(event.cursor)}>Reply</button>{/if}
    <MessageActions text={eventText(event)} />
    {#if delivery}<DeliveryLine {delivery} {agentName} {now} {latest} {onwithdraw} />{/if}
  {/snippet}
</MessageFrame>
