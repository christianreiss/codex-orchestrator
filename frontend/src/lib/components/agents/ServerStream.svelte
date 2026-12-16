<script lang="ts">
  /**
   * The Server filter's pane (AGT-1): what the server itself sent to agents (account, plan, quota and
   * presence notices, announcements), newest at the bottom. A read-only stream: nothing here can be
   * answered or sent. Loaded once when opened and on Refresh, never polled.
   */
  import ArrowLeft from "@lucide/svelte/icons/arrow-left";
  import ServerIcon from "@lucide/svelte/icons/server";
  import RefreshCw from "@lucide/svelte/icons/refresh-cw";
  import { untrack } from "svelte";
  import StateBlock from "#lib/components/page/StateBlock.svelte";
  import MessageThread from "#lib/components/agent-messaging/MessageThread.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { readServerStream } from "#lib/api/serverStream.ts";
  import type { AgentMessageMetadata } from "#lib/api/agentMessaging.ts";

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
      messages = result;
      failure = null;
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
  $effect(() => { heading?.focus({ preventScroll: true }); });
</script>

<div class="flex min-h-0 flex-1 flex-col" id="server-stream">
  <header class="flex shrink-0 items-center gap-2 border-b px-2 py-1.5 sm:px-4">
    <Button variant="ghost" size="icon" class="lg:hidden" aria-label="Back to conversations" onclick={onclose}><ArrowLeft class="h-4 w-4" /></Button>
    <span class="grid h-9 w-9 shrink-0 place-content-center rounded-md bg-muted" aria-hidden="true"><ServerIcon class="h-5 w-5" /></span>
    <div class="min-w-0 flex-1">
      <h2 bind:this={heading} tabindex="-1" class="text-body font-semibold focus-visible:ring-2 focus-visible:ring-ring"><!-- slop-ok: programmatic focus target (tabindex=-1) -->Server messages</h2>
      <p class="text-caption text-muted-foreground">Sent by the server to agents · read only{reveal ? "" : " · content hidden"}</p>
    </div>
    <Button variant="ghost" size="icon" class="pointer-coarse:size-11" aria-label="Refresh server messages" title="Refresh" disabled={fetching} onclick={load}><RefreshCw class="h-4 w-4" /></Button>
  </header>
  <div class="relative min-h-0 flex-1 overflow-y-auto p-3 sm:p-4">
    {#if failure && !messages}
      <StateBlock state="error" cause={failure} message={`Server messages could not be loaded: ${failure.message}`} onRetry={load} busy={fetching} />
    {:else if !messages}
      <StateBlock state="loading" rows={3} message="Loading server messages" />
    {:else if !messages.length}
      <StateBlock state="empty" message="The server has sent no messages to agents yet" />
    {:else}
      <MessageThread {messages} label="Server messages" class="rounded-md border p-3" />
    {/if}
  </div>
</div>
