<script lang="ts">
  /**
   * Chatty as a full page: the conversation directory beside the conversation.
   * Not /admin/chatty, which is the API (NAV-1). Settings stay on
   * /admin/settings#chatty; this page owns none.
   */
  import { resolve } from "$app/paths";
  import { createQuery } from "@tanstack/svelte-query";
  import { authStore } from "#lib/stores/auth.ts";
  import { CHATTY_HISTORY, chattyKeys, fetchChattyStatus } from "#lib/api/chatty.ts";
  import { PageShell, StateBlock } from "#lib/components/page/index.ts";
  import ChattyHistory from "#lib/components/chatty/ChattyHistory.svelte";
  import { page } from "$app/state";

  const can = $derived($authStore.can("chatty.use"));
  const status = createQuery(() => ({ queryKey: [...chattyKeys.status, $authStore.user?.id], queryFn: fetchChattyStatus, enabled: can, retry: false }));
  const conversationOpen = $derived(page.url.searchParams.has("c"));
</script>

<PageShell title="Chatty" description={`Your conversations with Chatty. It keeps the last ${CHATTY_HISTORY.limit} for ${CHATTY_HISTORY.days} days; only you can read them.`}
  class="chat-workspace h-full gap-3 {conversationOpen ? 'max-lg:[&>header]:sr-only' : ''}">
  {#if !can}
    <StateBlock state="denied" message="Chatty isn't available to your role" capability="chatty.use" />
  {:else if status.isPending}
    <StateBlock state="loading" rows={4} />
  {:else if status.isError}
    <StateBlock state="error" message="Chatty's status could not be read." cause={status.error} onRetry={() => void status.refetch()} />
  {:else if !status.data?.visible}
    <StateBlock state="disabled" message="Chatty is turned off" description="Your past conversations are kept while Chatty is off.">
      {#snippet action()}{#if $authStore.can("chatty.manage")}<a class="inline-flex items-center text-body-sm text-primary underline-offset-4 hover:underline" href={resolve("settings#chatty")}>Chatty settings</a>{/if}{/snippet}
    </StateBlock>
  {:else}
    <ChattyHistory />
  {/if}
</PageShell>
