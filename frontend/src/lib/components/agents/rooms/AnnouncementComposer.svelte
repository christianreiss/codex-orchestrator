<script lang="ts">
  /**
   * The composer of the built-in group All (AGT-12): the operator's announcement to every agent that is
   * online now. Informational: no reply is asked, offline agents are not woken and nothing is pushed to
   * agents that come online later. It publishes to `group:all` (never a room post, which would ask the
   * fleet to answer). The message and what became of it live in the publication, which outlives this view.
   */
  import ComposerField from "#lib/components/portal/ComposerField.svelte";
  import { agentPublishMutation, MAX_PUBLICATION_CONTENT_BYTES } from "#lib/api/agentGroups.ts";
  import type { Publication } from "#lib/components/agent-messaging/publication.svelte.ts";
  import { plural } from "#lib/verdict/verdict.ts";
  import { refusal } from "../conversation-gate";

  let { publication }: { publication: Publication } = $props();
  const publish = agentPublishMutation();
  const busy = $derived(publication.sending);
  const tooLong = $derived(publication.bytes > MAX_PUBLICATION_CONTENT_BYTES);
  /** The message as it stands did not go through: why, or null when its answer was lost. */
  const failed = $derived(!busy && publication.isRetry ? { refused: refusal(publication.error) } : null);
  /** How many agents the announcement just sent has reached. */
  let reached = $state<number | null>(null);
  async function send() {
    if (busy || !publication.text || tooLong) return;
    reached = null;
    reached = (await publication.send(publish.mutateAsync))?.recipient_count ?? null;
  }
</script>

<ComposerField id="announce-message" formLabel="Announce to all agents" label="Announcement to every online agent" placeholder="Announce to all online agents…" modifierOnly
  value={publication.content} oninput={(text) => (publication.content = text)} onsend={() => void send()} canSend={!busy && publication.text !== "" && !tooLong} {busy}
  sendLabel={failed && failed.refused === null ? "Retry send" : "Send"} describedBy="announce-help" noteId="announce-help" {note} {below} />

{#snippet note()}Reaches agents online now, without asking for replies; the others are not woken.{/snippet}
{#snippet below()}
  {#if tooLong}<p class="px-3 pt-1 text-body-sm text-destructive" role="alert">The announcement is {Math.round(publication.bytes / 1024)} KB; the limit is {MAX_PUBLICATION_CONTENT_BYTES / 1024} KB.</p>{/if}
  <p class="px-3 text-body-sm {failed ? (failed.refused === null ? 'text-warning' : 'text-destructive') : 'text-foreground'}" role={failed?.refused ? "alert" : "status"}>
    {#if failed}{failed.refused ?? "Send was not confirmed. Retry keeps the same request."}{:else if reached === 0}Posted. No agent was online to receive it.{:else if reached}Delivered to {plural(reached, "online agent", "online agents")}.{/if}
  </p>
{/snippet}
