<script lang="ts">
  /** Chatty as a full page. Not /admin/chatty, which is the API (NAV-1); its settings stay on /admin/settings#chatty. */
  import { createQuery } from "@tanstack/svelte-query";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import { chattyKeys, fetchChattyStatus } from "#lib/api/chatty.ts";
  import ChattyHistory, { newChat } from "#lib/components/chatty/ChattyHistory.svelte";
  import { PageShell, StateBlock } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { cn } from "#lib/utils/cn.ts";
  import SquarePen from "@lucide/svelte/icons/square-pen";

  const can = $derived($authStore.can("chatty.use"));
  const status = createQuery(() => ({ queryKey: [...chattyKeys.status, $authStore.user?.id], queryFn: fetchChattyStatus, enabled: can, retry: false }));
  const conversationOpen = $derived(page.url.searchParams.has("c"));
  const on = $derived(can && !!status.data?.visible);
</script>

<!-- Below lg an open conversation has a head of its own with the way back. -->
<PageShell title="Chatty" flush dense inlineActions class={cn("chat-workspace h-full", on && conversationOpen && "max-lg:[&>header]:sr-only")}>
  {#snippet actions()}
    {#if on}<Button class={cn("max-sm:w-11 max-sm:px-0", conversationOpen && "max-lg:hidden")} aria-label="New chat" onclick={() => void newChat()}><SquarePen class="h-4 w-4" aria-hidden="true" /><span class="max-sm:hidden">New chat</span></Button>{/if}
  {/snippet}
  {#if on}
    <ChattyHistory />
  {:else}
    <div class="px-[min(1rem,5vw)] py-5 md:px-6 lg:px-8">
      {#if !can}
        <StateBlock state="denied" message="Chatty isn't available to your role" capability="chatty.use" />
      {:else if status.isPending}
        <StateBlock state="loading" rows={4} />
      {:else if status.isError}
        <StateBlock state="error" message="Chatty's status could not be read." cause={status.error} onRetry={() => void status.refetch()} />
      {:else}
        <StateBlock state="disabled" message="Chatty is turned off" description="Your past conversations are kept while Chatty is off." action={$authStore.can("chatty.manage") ? settings : undefined} />
      {/if}
    </div>
  {/if}
</PageShell>

{#snippet settings()}<Button href={resolve("settings#chatty")} variant="outline">Chatty settings</Button>{/snippet}
