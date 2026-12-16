<script lang="ts">
  /**
   * The composer of the built-in group All (AGT-12): the operator's announcement to every agent that is
   * online now. Informational: no reply is asked, offline agents are not woken and nothing is pushed to
   * agents that come online later. It publishes to `group:all` (never a room post, which would ask the
   * fleet to answer). The draft stays in the room's draft; the request id stays until a send is confirmed,
   * so a retry after a lost response is the same publication.
   */
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { MediaQuery } from "svelte/reactivity";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { api, ApiError } from "#lib/api/client.ts";
  import { errorText } from "#lib/api/access-denied.ts";
  import { agentMessagingKeys } from "#lib/api/agentMessaging.ts";
  import { MAX_PUBLICATION_CONTENT_BYTES, type AgentPublication } from "#lib/api/agentGroups.ts";
  import { roomKeys, type RoomDraft } from "#lib/api/roomChats.ts";

  let { draft = $bindable() }: { draft: RoomDraft } = $props();
  const client = useQueryClient();
  const coarse = new MediaQuery("(pointer: coarse)");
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

<form class="chat-composer shrink-0 px-3 py-2 sm:px-4" aria-label="Announce to all agents" onsubmit={(e) => { e.preventDefault(); send(); }}>
  <div class="mx-auto max-w-[75ch] space-y-2">
  <div class="chat-field grid grid-cols-[minmax(0,1fr)_auto] items-end gap-1">
    <label for="announce-message" class="sr-only">Announcement to every online agent</label><!-- slop-ok: chat composer; grows with its content and sends on a key, unlike the form Textarea --><textarea
      id="announce-message"
      bind:value={draft.text}
      disabled={busy}
      rows="1"
      placeholder="Announce to every agent that is online…"
      aria-describedby="announce-help"
      aria-keyshortcuts="Control+Enter Meta+Enter"
      class="chat-input block max-h-40 min-h-9 w-full resize-none [field-sizing:content] bg-transparent px-2 py-1.5 pointer-coarse:py-2.5 text-body-sm leading-6 placeholder:text-muted-foreground outline-hidden"
      onkeydown={(e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.isComposing) { e.preventDefault(); send(); } }}></textarea>
    <Button type="submit" size="sm" class="rounded-full" disabled={busy || !draft.text.trim() || tooLong}>{busy ? "Sending…" : result?.kind === "unconfirmed" ? "Retry send" : "Send"}</Button>
  </div>
    <p id="announce-help" class="text-caption text-muted-foreground">
      Reaches the agents online now, as information: nobody is asked to reply, and agents that are offline or asleep are not woken or sent this later.{#if !coarse.current}{" "}Ctrl/⌘+Enter sends.{/if}
    </p>
    {#if tooLong}<p class="text-caption text-destructive" role="alert">The announcement is {Math.round(bytes / 1024)} KB; the limit is {MAX_PUBLICATION_CONTENT_BYTES / 1024} KB.</p>{/if}
    <p class="text-caption {result?.kind === 'refused' ? 'text-destructive' : result?.kind === 'unconfirmed' ? 'text-warning-muted-foreground' : 'text-muted-foreground'}" role={result?.kind === "refused" ? "alert" : "status"}>
      {#if result?.kind === "sent"}{result.text}{:else if result?.kind === "refused"}Not sent: {result.text}{:else if result?.kind === "unconfirmed"}Send was not confirmed. Retry keeps the same request.{/if}
    </p>
  </div>
</form>
