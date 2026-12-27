<script lang="ts">
  /** Work the emulated quota holds back: until when, and the way to try it again now. */
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { agentMessagingKeys, type AgentMessageMetadata } from "#lib/api/agentMessaging.ts";
  import { api } from "#lib/api/client.ts";
  import { Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";

  let { message, canManage, enabled }: { message: AgentMessageMetadata; canManage: boolean; enabled: boolean } = $props();
  const client = useQueryClient();
  const retry = createMutation(() => ({
    mutationFn: () => api.post(`/admin/agent-messaging/messages/${message.id}/quota-retry`, {}),
    onSuccess: () => client.invalidateQueries({ queryKey: agentMessagingKeys.all }),
  }));
  const wait = $derived(message.quota_emulation_wait);
</script>

{#if wait}
  <div class="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-body-sm">
    <span class="text-muted-foreground">{#if wait.manual_resume}Retry requested — awaiting the original receiver{:else}Held by emulated quota, resets <Timestamp value={wait.reset_at} />{/if}</span>
    {#if canManage && !wait.manual_resume}<Button size="sm" variant="outline" class="relative z-10" disabled={retry.isPending || !enabled} onclick={() => retry.mutate()}>Retry held work</Button>{/if}
    {#if retry.isError}<p role="alert" class="basis-full text-destructive">{retry.error.message}</p>{/if}
  </div>
{/if}
