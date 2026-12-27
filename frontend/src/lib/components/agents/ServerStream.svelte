<script lang="ts">
  /** What the server itself sent to agents, newest at the bottom; nothing here can be answered. Read when opened and on Refresh, never polled. */
  import ServerIcon from "@lucide/svelte/icons/server";
  import RefreshCw from "@lucide/svelte/icons/refresh-cw";
  import { tick, untrack } from "svelte";
  import StateBlock from "#lib/components/page/StateBlock.svelte";
  import MessageThread from "#lib/components/agent-messaging/MessageThread.svelte";
  import { IconAction } from "#lib/components/page/index.ts";
  import PaneHeader from "./PaneHeader.svelte";
  import { authStore } from "#lib/stores/auth.ts";
  import { readServerStream } from "#lib/api/serverStream.ts";
  import type { AgentMessageMetadata } from "#lib/api/agentMessaging.ts";
  import { focusTitle } from "#lib/utils/restore-focus.ts";

  let { onclose }: { onclose: () => void } = $props();
  const reveal = $derived($authStore.can("agent_messaging.reveal_content"));
  // A plain read, not a query (see `readServerStream`): once on open, again only on Refresh.
  let messages = $state<AgentMessageMetadata[] | null>(null);
  let failure = $state<Error | null>(null);
  let fetching = $state(false);
  let run: AbortController | null = null;
  async function load() {
    run?.abort();
    const controller = (run = new AbortController());
    fetching = true;
    try {
      const result = await readServerStream(reveal, controller.signal);
      if (controller.signal.aborted) return;
      // Opens at the newest message; a refresh moves only a reader who is there (INT-8).
      const follow = atEnd();
      messages = result;
      failure = null;
      if (follow) void tick().then(() => { if (scroller) scroller.scrollTop = scroller.scrollHeight; });
    } catch (error) {
      if (controller.signal.aborted) return;
      failure = error instanceof Error ? error : new Error("The server could not be reached.");
    } finally {
      if (run === controller) fetching = false;
    }
  }
  // Once the grants are known: the first read, and a changed grant (content shown or hidden) reads again.
  let readAs: boolean | null = null;
  $effect(() => {
    if (!$authStore.can("agent_messaging.read")) return;
    const as = reveal;
    if (untrack(() => readAs) === as) return;
    readAs = as;
    void untrack(load);
  });
  $effect(() => () => run?.abort());
  let heading = $state<HTMLHeadingElement | null>(null);
  $effect(() => focusTitle(heading));
  let scroller = $state<HTMLElement | null>(null);
  const atEnd = () => !messages || !scroller || scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 48;
</script>

<div class="flex min-h-0 flex-1 flex-col" id="server-stream">
  <PaneHeader title="Server messages" bind:heading onback={onclose}>
    {#snippet lead()}<span class="grid h-9 w-9 shrink-0 place-content-center rounded-md bg-secondary text-muted-foreground" aria-hidden="true"><ServerIcon class="h-4 w-4" /></span>{/snippet}
    {#snippet line()}<p>Notices to agents · read only{reveal ? "" : " · content hidden"}</p>{/snippet}
    {#snippet actions()}<IconAction label="Refresh server messages" disabled={fetching} onclick={() => void load()}><RefreshCw class={fetching ? "animate-spin motion-reduce:animate-none" : ""} /></IconAction>{/snippet}
  </PaneHeader>
  <!-- svelte-ignore a11y_no_noninteractive_tabindex (The scrolling history needs keyboard focus.) -->
  <div bind:this={scroller} role="region" aria-label="Server message history" tabindex="0" class="relative min-h-0 flex-1 overflow-y-auto overscroll-contain px-[min(1rem,5vw)] py-4 outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-6">
    {#if failure && !messages}
      <StateBlock state="error" cause={failure} message={`Could not load the server messages: ${failure.message}`} onRetry={load} busy={fetching} />
    {:else if !messages}
      <StateBlock state="loading" rows={3} message="Loading server messages" />
    {:else if !messages.length}
      <StateBlock state="empty" message="The server has sent no messages to agents yet" />
    {:else}
      {#if failure}<div class="mb-3"><StateBlock state="stale" cause={failure} message="Could not refresh the server messages." onRetry={load} busy={fetching} /></div>{/if}
      <MessageThread {messages} label="Server messages" class="mx-auto max-w-[75ch]" />
    {/if}
  </div>
</div>
