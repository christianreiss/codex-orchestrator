<script lang="ts">
  /**
   * Agent-to-agent messages as a chat: decoded text in bubbles with the time,
   * oldest first. Per conversation, the agent that spoke first sits on the
   * left and the other on the right; the name shows where the speaker changes.
   * Delivery plumbing stays out of the bubble — callers add it via `detail`.
   */
  import type { Snippet } from "svelte";
  import { tick } from "svelte";
  import type { AgentMessageMetadata } from "#lib/api/agentMessaging.ts";
  import DaySeparator from "#lib/components/portal/DaySeparator.svelte";
  import MessageContent from "#lib/components/portal/MessageContent.svelte";
  import { dayKey, dayLabel } from "#lib/portal/grouping.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { formatDateTime, formatTime } from "#lib/utils/format.ts";
  import { routeLabel } from "./messaging-labels";

  let {
    messages,
    label,
    follow = false,
    class: className,
    detail,
  }: {
    messages: AgentMessageMetadata[];
    /** Accessible name of the scroll region. */
    label: string;
    /** Own the scrolling and keep the newest message in view while the reader is at the bottom. */
    follow?: boolean;
    class?: string;
    detail?: Snippet<[AgentMessageMetadata]>;
  } = $props();

  const ordered = $derived(
    [...messages].sort((a, b) => (a.conversation_id === b.conversation_id ? a.sequence - b.sequence : a.created_at.localeCompare(b.created_at))),
  );
  // The left speaker of each conversation is whoever spoke first in view.
  const leftOf = $derived.by(() => {
    const map = new Map<string, string>();
    for (const message of ordered) if (!map.has(message.conversation_id)) map.set(message.conversation_id, message.sender.id);
    return map;
  });
  const rows = $derived(
    ordered.map((message, index) => {
      const previous = ordered[index - 1];
      const right = leftOf.get(message.conversation_id) !== message.sender.id;
      return {
        message,
        right,
        day: !previous || dayKey(previous.created_at) !== dayKey(message.created_at) ? dayLabel(message.created_at) : null,
        named: !previous || previous.sender.id !== message.sender.id || previous.conversation_id !== message.conversation_id,
      };
    }),
  );
  const mixed = $derived(leftOf.size > 1);

  let scroller = $state<HTMLDivElement | null>(null);
  let pinned = true;
  function onScroll() {
    if (!scroller) return;
    pinned = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 48;
  }
  // Open at the newest message; later arrivals follow only a reader already at the bottom (INT-8).
  $effect(() => {
    void rows.length;
    if (!follow || !scroller || !pinned) return;
    void tick().then(() => { if (scroller) scroller.scrollTop = scroller.scrollHeight; });
  });

  const failed = (status: string) => status === "dead" || status === "ambiguous" || status === "expired" || status === "canceled";
</script>

{#snippet thread()}
  <ol class="flex flex-col gap-1" aria-label={follow ? undefined : label}>
    {#each rows as row (row.message.id)}
      {@const message = row.message}
      {#if row.day}<li><DaySeparator label={row.day} /></li>{/if}
      <li class={cn("flex min-w-0 flex-col", row.right ? "items-end" : "items-start")}>
        {#if row.named}
          <span class="mt-2 max-w-[85%] truncate px-1 text-caption font-semibold text-muted-foreground">
            {routeLabel(message.sender)}{#if mixed}<span class="font-normal">{" → "}{routeLabel(message.target)}</span>{/if}
          </span>
        {/if}
        <div
          class={cn(
            "max-w-[85%] min-w-0 rounded-2xl px-3 py-2 text-foreground",
            row.right ? "rounded-br-md bg-info-muted" : "rounded-bl-md bg-muted",
            failed(message.status) && "ring-1 ring-destructive",
          )}
        >
          {#if message.content !== undefined}
            <MessageContent text={message.content} />
          {:else}
            <p class="text-body-sm italic text-muted-foreground">Content hidden</p>
          {/if}
        </div>
        <span class="px-1 text-caption text-muted-foreground">
          <time datetime={message.created_at} title={formatDateTime(message.created_at)}>{formatTime(message.created_at)}</time>{#if message.status !== "completed"}<span class={failed(message.status) ? "text-destructive" : undefined}>{" · "}{message.status}</span>{/if}
        </span>
        {#if detail}<div class={cn("flex w-full max-w-[85%] px-1", row.right && "justify-end")}>{@render detail(message)}</div>{/if}
      </li>
    {/each}
  </ol>
{/snippet}

{#if follow}
  <!-- svelte-ignore a11y_no_noninteractive_tabindex (The scrollable transcript needs keyboard focus for arrow and PageDown scrolling.) -->
  <div
    bind:this={scroller}
    onscroll={onScroll}
    role="region"
    aria-label={label}
    tabindex="0"
    class={cn("relative overflow-y-auto overscroll-contain pr-1 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring", className)}
  >
    {@render thread()}
  </div>
{:else}
  <div class={className}>{@render thread()}</div>
{/if}
