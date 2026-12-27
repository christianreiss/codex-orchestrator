<script lang="ts">
  /**
   * A session's conversation as it happened: messages in groups, questions, milestones, and the steps between
   * them. New entries never move a reader who is not at the end; a button offers the way there (INT-8).
   */
  import { fade, fly } from "svelte/transition";
  import ArrowDownIcon from "@lucide/svelte/icons/arrow-down";
  import { buildTimeline, GROUP_GAP_MS, visibleTimeline, eventText, isImportant, settledImportant } from "#lib/portal/grouping.ts";
  import type { EventRow, TimelineSource } from "#lib/portal/types.ts";
  import type { AgentSessionRow } from "#lib/api/agentSessions.ts";
  import { agentName } from "#lib/components/agents/session-text.ts";
  import { deliveryIndex, mergeDelivery, type DeliveryStatus } from "#lib/agents/delivery.ts";
  import type { MessageDelivery } from "#lib/agents/types.ts";
  import { prefersReducedMotion } from "#lib/portal/browser.ts";
  import { motionMs } from "#lib/utils/motion.ts";
  import DaySeparator from "./DaySeparator.svelte";
  import TimeSeparator from "./TimeSeparator.svelte";
  import LifecycleRule from "./LifecycleRule.svelte";
  import MessageBubble from "./MessageBubble.svelte";
  import PromptCard from "./PromptCard.svelte";
  import StatusLine from "./StatusLine.svelte";
  import StatusRun from "./StatusRun.svelte";
  import CloseNotice from "./CloseNotice.svelte";

  let { portal, agent, deliveries, ladder = null, working = false, onreply, onwithdraw, onresolvenotice, onacknowledge }: {
    portal: TimelineSource;
    agent: AgentSessionRow;
    /** The page's `deliveries[]` (receipts outside the event tail). */
    deliveries?: MessageDelivery[];
    /** The daemon resume ladder for one own message without S6 delivery (cursor and word). */
    ladder?: { cursor: number; status: DeliveryStatus } | null;
    /** The agent is at work: its newest step carries the live mark. */
    working?: boolean;
    onreply?: (cursor:number)=>void;
    /** Withdraw an own message by its server id. */
    onwithdraw?: (messageId: string) => Promise<void>;
    /** Mark an open notice resolved by its id; absent without manage rights. */
    onresolvenotice?: (noticeId: string) => Promise<void>;
    /** "Got it" on an important message, by its event cursor; absent without manage rights. */
    onacknowledge?: (cursor: number) => Promise<void>;
  } = $props();
  /** Notices the server still lists as open; a notice event offers "Mark resolved" only while it is one. */
  const openNotices = $derived(new Set((agent.notices ?? []).map((n) => n.id)));

  let scroller = $state<HTMLElement | null>(null);
  const items = $derived(buildTimeline(visibleTimeline(portal.timeline, agent.pending_prompt)));
  const settled = $derived(settledImportant(portal.timeline));
  /**
   * An important message is highlighted while it still asks for the operator:
   * until he acknowledges it, or for a notice, while the notice is open.
   */
  function highlight(event: EventRow): "open" | "settled" | null {
    if (!isImportant(event)) return null;
    const notice = typeof event.payload.notice_id === "string" ? event.payload.notice_id : null;
    if (settled.acknowledged.has(event.cursor)) return "settled";
    if (notice && (settled.resolvedNotices.has(notice) || !openNotices.has(notice))) return "settled";
    return "open";
  }
  const delivery = $derived(deliveryIndex(portal.timeline, deliveries));
  const newest = $derived(portal.timeline.findLast((event) => event.type === "user_message")?.cursor ?? null);
  const idOf = (value: unknown) => (typeof value === "string" ? value : null);

  /** Steps between two messages of the agent do not start a new group. */
  function startsGroup(index: number): boolean {
    const item = items[index]!;
    if (item.kind !== "event" || !item.startsGroup || item.role !== "agent") return true;
    const before = items.slice(0, index).findLast((other) => other.kind !== "run" && !(other.kind === "event" && other.role === "status"));
    return before?.kind !== "event" || before.role !== "agent" || Date.parse(item.event.created_at) - Date.parse(before.event.created_at) >= GROUP_GAP_MS;
  }

  const ATTENTION_BOTTOM_GAP = 80;

  function scrollToBottom(smooth: boolean) {
    if (!scroller) return;
    scroller.scrollTo({ top: scroller.scrollHeight, behavior: smooth && !prefersReducedMotion() ? "smooth" : "auto" });
  }

  $effect(() => {
    portal.setScroller(scrollToBottom);
  });

  /** Bring a quoted original (a replied message or an answered question) into view and focus it. */
  function jumpTo(cursor: number) {
    const node = document.getElementById(`session-event-${cursor}`);
    node?.scrollIntoView({ block: "center" });
    node?.focus({ preventScroll: true });
  }

  function onScroll() {
    if (!scroller) return;
    portal.setAtBottom(scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < ATTENTION_BOTTOM_GAP);
  }
</script>

<div class="relative flex min-h-0 flex-1 flex-col">
  <!-- svelte-ignore a11y_no_noninteractive_tabindex (The scrollable timeline needs keyboard focus for arrow and PageDown scrolling.) -->
  <div
    bind:this={scroller}
    onscroll={onScroll}
    class="@container/chat relative min-h-0 flex-1 overflow-y-auto overscroll-contain px-[min(1rem,5vw)] pb-6 outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-6"
    tabindex="0"
    role="region"
    aria-label="Session timeline"
  >
    {#if items.length === 0}<p class="grid h-full place-content-center text-body text-muted-foreground">No messages yet.</p>{/if}

    {#each items as item, index (item.id)}
      <div in:fly={{ y: 6, duration: motionMs(180) }}>
        {#if item.kind === "day"}
          <DaySeparator label={item.label} />
        {:else if item.kind === "time"}
          <TimeSeparator label={item.label} />
        {:else if item.kind === "run"}
          <StatusRun events={item.events} />
        {:else if item.role === "prompt"}
          <PromptCard event={item.event} engine={agent.engine} agentName={agentName(agent)} />
        {:else if item.role === "close"}
          <CloseNotice event={item.event} />
        {:else if item.role === "lifecycle"}
          <LifecycleRule event={item.event} />
        {:else if item.role === "you" || item.role === "agent"}
          {@const original = portal.timeline.find(e => e.cursor === item.event.payload.reply_to)}
          {@const question = item.role === "you" && typeof item.event.payload.prompt_id === "string" ? portal.timeline.find(e => e.type === "waiting_input" && e.payload.prompt_id === item.event.payload.prompt_id) : undefined}
          {@const messageId = typeof item.event.payload.message_id === "string" ? item.event.payload.message_id : null}
          {@const noticeId = typeof item.event.payload.notice_id === "string" && openNotices.has(item.event.payload.notice_id) ? item.event.payload.notice_id : null}
          {@const marked = highlight(item.event)}
          {@const cursor = item.event.cursor}
          <MessageBubble
            first={(item.startsGroup && startsGroup(index)) || marked === "open"}
            last={item.endsGroup}
            highlight={marked}
            onacknowledge={onacknowledge && marked === "open" && !noticeId ? () => onacknowledge(cursor) : undefined}
            event={item.event}
            role={item.role}
            delivery={item.role === "you" ? (mergeDelivery(idOf(item.event.payload.message_id), idOf(item.event.payload.client_message_id), delivery) ?? (ladder?.cursor === item.event.cursor ? ladder.status : null)) : null}
            now={portal.now}
            latest={item.event.cursor === newest}
            onwithdraw={onwithdraw && messageId ? () => onwithdraw(messageId) : undefined}
            onresolve={onresolvenotice && noticeId ? () => onresolvenotice(noticeId) : undefined}
            session={agent.id}
            {onreply}
            agentName={agentName(agent)}
            engine={agent.engine}
            replyName={original?.type === "user_message" ? "You" : agent.launch_name || "Agent"}
            replyText={original ? eventText(original) : undefined}
            onjump={original ? () => jumpTo(original.cursor) : undefined}
            questionText={question ? eventText(question) : undefined}
            onquestion={question ? () => jumpTo(question.cursor) : undefined}
          />
        {:else}
          <StatusLine event={item.event} live={working && index === items.length - 1} />
        {/if}
      </div>
    {/each}
  </div>

  {#if !portal.atBottom}
    <button
      type="button"
      transition:fade={{ duration: motionMs(150) }}
      class="absolute bottom-3 left-1/2 inline-flex min-h-9 -translate-x-1/2 items-center gap-1.5 rounded-full bg-popover pl-3.5 pr-3 text-body-sm font-medium shadow-pop outline-hidden transition-colors hover:bg-secondary focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11"
      onclick={() => scrollToBottom(true)}
    >
      {portal.missed > 0 ? `${portal.missed} new` : "Latest"}<ArrowDownIcon class="h-3.5 w-3.5" aria-hidden="true" />
    </button>
  {/if}
</div>
