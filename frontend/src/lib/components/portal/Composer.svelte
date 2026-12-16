<script lang="ts">
  import type { Snippet } from "svelte";
  import { MediaQuery } from "svelte/reactivity";
  import ArrowUpIcon from "@lucide/svelte/icons/arrow-up";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { isSendKey } from "#lib/utils/send-key.ts";

  /**
   * The direct-chat composer. It never decides who may send: the conversation
   * gate does (`blockedReason`). Transport staleness never blocks it (INT-6);
   * the server answers with a delivery or a refusal, and the draft stays.
   */
  let {
    attachments,
    sending,
    draft,
    ondraft,
    onsend,
    input = $bindable(null),
    blockedReason = "",
    readOnly = false,
    placeholder = "Message the agent…",
    hasAttachments = false,
    hint = "",
    sendLabel = "Send",
  }: {
    attachments: Snippet;
    sending: boolean;
    /** Owned by the conversation state so it survives this component unmounting. */
    draft: string;
    ondraft: (text: string) => void;
    onsend: (text: string) => Promise<boolean>;
    input?: HTMLTextAreaElement | null;
    /** Why Send is unavailable (offline, ended, permission, a buttons-only question); empty when it can send. */
    blockedReason?: string;
    /** A read-only conversation has no input at all, only the reason. */
    readOnly?: boolean;
    /** What sending does beyond delivery (a restart on the host), before the key hint. */
    hint?: string;
    sendLabel?: string;
    placeholder?: string;
    hasAttachments?: boolean;
  } = $props();

  /**
   * The text is cleared by the store on success and handed back on failure.
   * Clearing it here at submit time meant a rejected send destroyed the draft
   * along with its optimistic bubble, leaving nothing to retry.
   */
  function submit() {
    const value = draft.trim();
    if ((!value && !hasAttachments) || sending || blockedReason) return;
    void onsend(value);
  }

  const coarse = new MediaQuery("(pointer: coarse)");
  /** The plain "Send" is the arrow; any other wording ("Continue", "Sending…") is shown. */
  const arrow = $derived(!sending && sendLabel === "Send");

  function onKeydown(event: KeyboardEvent) {
    if (isSendKey(event, coarse.current)) {
      event.preventDefault();
      submit();
    }
  }
</script>

<footer class="portal-composer chat-composer bg-card px-3 pb-[calc(0.5rem+env(safe-area-inset-bottom))] pt-1 sm:px-4">
  {#if readOnly}
    <p class="py-1.5 text-center text-caption text-muted-foreground">{blockedReason}</p>
  {:else}
    <!--
      The form stays mounted when the agent stops accepting instructions. It
      used to be replaced outright by this sentence, so a presence flip while
      someone was typing destroyed what they had written.
    -->
    {#if blockedReason}
      <p id="portal-composer-reason" class="pb-1.5 text-center text-caption text-muted-foreground">{blockedReason}</p>
    {/if}
    <form
      class="portal-composer-form chat-field mx-auto grid max-w-[75ch] grid-cols-[auto_minmax(0,1fr)_auto] items-end gap-1"
      onsubmit={(event) => { event.preventDefault(); submit(); }}
    >
      {@render attachments()}
      <label class="sr-only" for="portal-composer">Message this agent</label>
      <!-- slop-ok: chat composer; grows with its content and sends on a key, unlike the form Textarea --><textarea
        bind:this={input}
        value={draft}
        oninput={(event) => ondraft(event.currentTarget.value)}
        id="portal-composer"
        rows="1"
        maxlength="32768"
        {placeholder}
        aria-keyshortcuts="Enter Control+Enter Meta+Enter"
        aria-describedby={blockedReason ? "portal-composer-reason portal-composer-hint" : "portal-composer-hint"}
        onkeydown={onKeydown}
        class="chat-input max-h-40 [field-sizing:content] min-h-9 w-full resize-none bg-transparent px-2 py-1.5 pointer-coarse:py-2.5 text-body-sm leading-6 placeholder:text-muted-foreground outline-hidden"
      ></textarea>
      <Button type="submit" size={arrow ? "icon" : "sm"} class="rounded-full" aria-label={arrow ? sendLabel : undefined} title={arrow ? sendLabel : undefined} disabled={sending || (!draft.trim() && !hasAttachments) || Boolean(blockedReason)}>{#if arrow}<ArrowUpIcon class="h-4 w-4" />{:else}{sending ? "Sending…" : sendLabel}{/if}</Button>
    </form>
    <p id="portal-composer-hint" class="mx-auto mt-1 max-w-[75ch] text-caption text-muted-foreground">
      <!-- No send shortcut while a reason blocks sending. -->
      {#if blockedReason || coarse.current}{hint}{:else}{#if hint}{hint} · {/if}Enter sends · Shift+Enter adds a line{/if}
    </p>
  {/if}
</footer>

<style>
  /* With large text on a phone the field gets its own row above the buttons instead of a sliver between them. */
  .portal-composer { container-type: inline-size; }
  @container (max-width: 16rem) {
    .portal-composer-form #portal-composer { order: -1; grid-column: 1 / -1; }
    .portal-composer-form > :global(button[type="submit"]) { grid-column: 3; }
  }
</style>
