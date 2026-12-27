<script lang="ts">
  /**
   * The composer of a direct chat. It never decides who may send: the conversation gate does
   * (`blockedReason`). Transport staleness never blocks it (INT-6), and the draft stays with the conversation
   * whatever happens to this component.
   */
  import type { Snippet } from "svelte";
  import ComposerField from "./ComposerField.svelte";

  type Props = {
    attachments: Snippet;
    /** The message being answered. */
    context?: Snippet;
    sending: boolean;
    draft: string;
    ondraft: (text: string) => void;
    onsend: (text: string) => Promise<boolean>;
    input?: HTMLTextAreaElement | null;
    /** Why Send is unavailable (offline, ended, permission, a buttons-only question); empty when it can send. */
    blockedReason?: string;
    /** A read-only conversation has no input at all, only the reason. */
    readOnly?: boolean;
    placeholder?: string;
    hasAttachments?: boolean;
    /** What sending does beyond delivery (a restart on the host). */
    hint?: string;
    sendLabel?: string;
  };
  let { attachments, context, sending, draft, ondraft, onsend, input = $bindable(null), blockedReason = "", readOnly = false, placeholder = "Message the agent…", hasAttachments = false, hint = "", sendLabel = "Send" }: Props = $props();
  const canSend = $derived(!sending && !blockedReason && (Boolean(draft.trim()) || hasAttachments));
</script>

{#if readOnly}
  <p class="py-3 text-center text-body-sm text-muted-foreground">{blockedReason}</p>
{:else}
  <!-- The field stays when the agent stops taking messages: a flip while somebody types must not take the text away. -->
  {#if blockedReason}<p id="portal-composer-reason" class="pb-2 text-center text-body-sm text-muted-foreground">{blockedReason}</p>{/if}
  <ComposerField id="portal-composer" label="Message this agent" value={draft} oninput={ondraft} onsend={() => void onsend(draft.trim())} {canSend} busy={sending} {sendLabel} {placeholder} maxlength={32768}
    describedBy={blockedReason ? "portal-composer-reason portal-composer-hint" : "portal-composer-hint"} noteId="portal-composer-hint" note={hint ? consequence : undefined} quiet={Boolean(blockedReason)} bind:input {attachments} {context} />
{/if}

{#snippet consequence()}{hint}{/snippet}
