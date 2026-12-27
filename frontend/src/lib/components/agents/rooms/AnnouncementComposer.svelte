<script lang="ts">
  /**
   * The composer of the built-in group All (AGT-12): the operator's announcement to every agent that is
   * online now. Informational: no reply is asked, offline agents are not woken and nothing is pushed to
   * agents that come online later. It publishes to `group:all` (never a room post, which would ask the
   * fleet to answer). The draft stays in the room's draft; the request id stays until a send is confirmed,
   * so a retry after a lost response is the same publication.
   */
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import ComposerField from "#lib/components/portal/ComposerField.svelte";
  import { api, ApiError } from "#lib/api/client.ts";
  import { errorText } from "#lib/api/access-denied.ts";
  import { agentMessagingKeys } from "#lib/api/agentMessaging.ts";
  import { MAX_PUBLICATION_CONTENT_BYTES, type AgentPublication } from "#lib/api/agentGroups.ts";
  import { roomKeys, type RoomDraft } from "#lib/api/roomChats.ts";

  let { draft = $bindable() }: { draft: RoomDraft } = $props();
  const client = useQueryClient();
  let requestId = $state(crypto.randomUUID());
  let result = $state<{ kind: "sent"; text: string } | { kind: "unconfirmed" } | { kind: "refused"; text: string } | null>(null);
  const bytes = $derived(new TextEncoder().encode(draft.text).length);
  const tooLong = $derived(bytes > MAX_PUBLICATION_CONTENT_BYTES);
  const publish = createMutation(() => ({
    mutationFn: (content: string) => api.post<AgentPublication>("/admin/agent-messaging/publish", { topic: "group:all", content, client_message_id: requestId }),
    onSuccess: (publication) => {
      draft.text = "";
      requestId = crypto.randomUUID();
      const count = publication.recipient_count;
      result = { kind: "sent", text: count === 0 ? "Posted. No agent was online to receive it." : `Delivered to ${count} online ${count === 1 ? "agent" : "agents"}.` };
    },
    onError: (error: unknown) => {
      // A lost response may have gone through: the same request id makes the retry the same publication.
      result = error instanceof ApiError ? { kind: "refused", text: errorText(error) ?? "The server refused it." } : { kind: "unconfirmed" };
    },
    onSettled: () => {
      void client.invalidateQueries({ queryKey: roomKeys });
      void client.invalidateQueries({ queryKey: agentMessagingKeys.all });
    },
  }));
  const busy = $derived(publish.isPending);
  function send() {
    if (busy || !draft.text.trim() || tooLong) return;
    result = null;
    publish.mutate(draft.text);
  }
</script>

<ComposerField id="announce-message" formLabel="Announce to all agents" label="Announcement to every online agent" placeholder="Announce to all online agents…" modifierOnly
  value={draft.text} oninput={(text) => (draft.text = text)} onsend={send} canSend={!busy && Boolean(draft.text.trim()) && !tooLong} {busy} disabled={busy}
  sendLabel={result?.kind === "unconfirmed" ? "Retry send" : "Send"} describedBy="announce-help" noteId="announce-help" {note} {below} />

{#snippet note()}Reaches agents online now, without asking for replies; the others are not woken.{/snippet}
{#snippet below()}
  {#if tooLong}<p class="px-3 pt-1 text-body-sm text-destructive" role="alert">The announcement is {Math.round(bytes / 1024)} KB; the limit is {MAX_PUBLICATION_CONTENT_BYTES / 1024} KB.</p>{/if}
  <p class="px-3 text-body-sm {result?.kind === 'refused' ? 'text-destructive' : result?.kind === 'unconfirmed' ? 'text-warning' : 'text-foreground'}" role={result?.kind === "refused" ? "alert" : "status"}>
    {#if result?.kind === "sent"}{result.text}{:else if result?.kind === "refused"}Not sent: {result.text}{:else if result?.kind === "unconfirmed"}Send was not confirmed. Retry keeps the same request.{/if}
  </p>
{/snippet}
