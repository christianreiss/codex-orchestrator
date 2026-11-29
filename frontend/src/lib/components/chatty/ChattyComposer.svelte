<script lang="ts">
  /**
   * Chatty's composer: page-context chip, autosizing 16 px field, model chip,
   * `/` command menu and one Send button that turns into a labelled Stop while
   * a request is active. Enter sends and Shift+Enter adds a line (assistant
   * convention, documented in DESIGN.md). The draft belongs to the panel's
   * single state owner; this component only edits it.
   */
  import { tick } from "svelte";
  import type { ChattyStatus, Engine, Selection } from "$lib/api/chatty";
  import { slashMatches, SLASH_COMMANDS, type SlashCommand } from "./slash";
  import ModelPicker from "./ModelPicker.svelte";
  import ArrowUp from "@lucide/svelte/icons/arrow-up";
  import MapPin from "@lucide/svelte/icons/map-pin";
  import Square from "@lucide/svelte/icons/square";
  import X from "@lucide/svelte/icons/x";

  type Props = {
    draft: string;
    input?: HTMLTextAreaElement;
    contextLabel: string | null;
    canSend: boolean;
    stoppable: boolean;
    busy: boolean;
    answering: boolean;
    engines: ChattyStatus["engines"];
    selection: Selection | undefined;
    selectionLocked: boolean;
    showHelp: boolean;
    /** No engine can answer: the field still edits the draft, but says why nothing can be sent. */
    offline?: boolean;
    /** A change waits for the operator's OK: Stop steps back so the card's buttons lead. */
    waiting?: boolean;
    /** The pending proposal expired on the client clock; only Stop moves on. */
    expiredProposal?: boolean;
    onDraft: () => void;
    onSubmit: (text: string) => void;
    onStop: () => void;
    onDropContext: () => void;
    onSelect: (engine: Engine | null, model: string | null) => void;
    onCloseHelp: () => void;
  };
  let {
    draft = $bindable(), input = $bindable(), contextLabel, canSend, stoppable, busy, answering, engines, selection, selectionLocked,
    showHelp, offline = false, waiting = false, expiredProposal = false, onDraft, onSubmit, onStop, onDropContext, onSelect, onCloseHelp,
  }: Props = $props();

  let menu = $state<HTMLUListElement>();
  /** Escape hides the command menu for the draft it was shown for. */
  let dismissedFor = $state<string | null>(null);
  const matches = $derived(dismissedFor === draft ? [] : slashMatches(draft));
  /** Why Enter cannot send right now; shown only after a blocked attempt, so the draft is never lost silently. */
  const blockedReason = $derived(
    offline ? "Chatty can't reach an AI right now. Your draft stays here."
    : waiting && expiredProposal ? "The proposal expired. Stop the request to ask again."
    : waiting ? "Decide on the change above first, or stop the request."
    : stoppable ? "Chatty is still working. Wait for the answer or stop it."
    : null,
  );
  let blocked = $state<string | null>(null);
  $effect(() => { void draft; blocked = null; });

  function autosize() {
    if (!input) return;
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight, 205)}px`;
  }
  $effect(() => { void draft; void tick().then(autosize); });

  async function choose(command: SlashCommand) {
    if (command.args && !command.args.startsWith("[")) {
      draft = `/${command.name} `; onDraft();
      await tick(); input?.focus();
      return;
    }
    onSubmit(`/${command.name}`);
  }
  function submit() {
    // A bare unique command prefix ("/sta") runs that command.
    const bare = /^\/[a-z]*$/i.test(draft.trim()) ? slashMatches(draft.trim()) : [];
    if (bare.length === 1 && bare[0]!.name !== draft.trim().slice(1)) return void choose(bare[0]!);
    if (!draft.trim()) return;
    if (!canSend && blockedReason && !draft.trim().startsWith("/")) { blocked = blockedReason; return; }
    onSubmit(draft);
  }
  function fieldKeys(event: KeyboardEvent) {
    if (event.key === "ArrowDown" && matches.length) {
      event.preventDefault();
      (menu?.querySelector("button") as HTMLButtonElement | null)?.focus();
      return;
    }
    // Escape closes the innermost layer first; only an otherwise unhandled Escape minimizes the panel.
    if (event.key === "Escape" && (showHelp || matches.length)) {
      event.preventDefault(); event.stopPropagation();
      if (matches.length) dismissedFor = draft; else onCloseHelp();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); submit(); }
  }
  function menuKeys(event: KeyboardEvent) {
    const buttons = [...(menu?.querySelectorAll("button") ?? [])] as HTMLButtonElement[];
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next = event.key === "ArrowDown" ? index + 1 : index - 1;
      if (next < 0) input?.focus(); else buttons[Math.min(next, buttons.length - 1)]?.focus();
    } else if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); input?.focus(); }
  }
</script>

<div class="chatty-composer shrink-0 border-t bg-background p-3">
  {#if showHelp}
    <section class="mb-2 rounded-lg border bg-card p-3 text-body-sm" aria-labelledby="chatty-help-title">
      <div class="flex items-center justify-between gap-2">
        <h3 id="chatty-help-title" class="font-semibold">Commands</h3>
        <button type="button" class="chatty-icon-button" aria-label="Close the command list" onclick={() => { onCloseHelp(); input?.focus(); }}><X size={16} /></button>
      </div>
      <dl class="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
        {#each SLASH_COMMANDS as command (command.name)}<dt class="font-mono">/{command.name}{command.args ? ` ${command.args}` : ""}</dt><dd class="text-muted-foreground">{command.description}</dd>{/each}
      </dl>
      <p class="mt-2 text-caption text-muted-foreground">Commands that only change the panel never reach the AI. The others send an ordinary question.</p>
    </section>
  {/if}
  {#if matches.length}
    <ul bind:this={menu} class="mb-2 max-h-56 overflow-y-auto rounded-lg border bg-popover p-1 shadow-pop" aria-label="Chatty commands">
      {#each matches as command (command.name)}
        <li>
          <button type="button" class="command-row" onkeydown={menuKeys} onclick={() => void choose(command)}>
            <span class="font-mono font-medium">/{command.name}{command.args ? ` ${command.args}` : ""}</span>
            <span class="min-w-0 flex-1 truncate text-muted-foreground">{command.description}</span>
          </button>
        </li>
      {/each}
    </ul>
  {/if}
  <form class="composer-box rounded-lg border border-input focus-within:border-ring {offline ? 'bg-muted' : 'bg-card'}" onsubmit={(e) => { e.preventDefault(); submit(); }}>
    {#if contextLabel}
      <div class="flex min-w-0 px-2 pt-2">
        <span class="inline-flex min-w-0 max-w-full items-center gap-1 rounded bg-muted py-0.5 pl-2 pr-0.5 text-caption text-muted-foreground">
          <MapPin size={14} class="shrink-0" aria-hidden="true" />
          <span class="min-w-0 truncate" title={contextLabel}>On: {contextLabel}</span>
          <button type="button" class="chip-close" aria-label={`Don't send the page context (${contextLabel})`} title="Don't send this page as context" onclick={() => { onDropContext(); input?.focus(); }}><X size={14} aria-hidden="true" /></button>
        </span>
      </div>
    {/if}
    <textarea bind:this={input} bind:value={draft} oninput={onDraft} onkeydown={fieldKeys} rows="1" maxlength="16000"
      aria-label="Message to Chatty" placeholder={answering ? "Answer Chatty…" : "Ask Chatty… (/ for commands)"}
      class="chatty-field block w-full min-w-0 resize-none bg-transparent px-3 py-2 focus-visible:outline-none"></textarea><!-- slop-ok: the surrounding composer box shows focus-within -->
    <div class="flex min-w-0 items-center justify-between gap-2 px-1 pb-1">
      <ModelPicker {engines} {selection} locked={selectionLocked} {onSelect} />
      {#if stoppable}
        <button type="button" class="send-button stop" class:quiet={waiting} disabled={busy} onclick={onStop} aria-label="Stop request">
          <Square size={14} fill="currentColor" aria-hidden="true" /><span>Stop</span>
        </button>
      {:else}
        <button type="submit" class="send-button" aria-label="Send message" disabled={!canSend || !draft.trim()}><ArrowUp size={16} aria-hidden="true" /></button>
      {/if}
    </div>
  </form>
  <p class="text-caption text-muted-foreground {blocked ? 'mt-1.5' : ''}" aria-live="polite">{blocked ?? ""}</p>
</div>

<style>
  .chatty-field { font-size: 1rem; line-height: 1.6; max-height: 205px; }
  .composer-box:focus-within { box-shadow: 0 0 0 1px hsl(var(--ring)); }
  .send-button { display: inline-flex; min-width: 36px; min-height: 36px; align-items: center; justify-content: center; gap: .375rem; border-radius: var(--radius-sm); background: hsl(var(--primary)); color: hsl(var(--primary-foreground)); font-size: .875rem; font-weight: 500; transition: background-color var(--dur, .12s), opacity var(--dur, .12s); }
  .send-button:hover:not(:disabled) { background: hsl(var(--primary) / .9); }
  .send-button:disabled { opacity: .4; cursor: not-allowed; }
  .send-button.stop { padding: 0 .75rem; background: hsl(var(--foreground)); color: hsl(var(--background)); }
  .send-button.stop:hover:not(:disabled) { background: hsl(var(--foreground) / .85); }
  .send-button.stop.quiet { background: transparent; color: hsl(var(--foreground)); box-shadow: inset 0 0 0 1px hsl(var(--input)); }
  .send-button.stop.quiet:hover:not(:disabled) { background: hsl(var(--accent)); }
  .send-button:focus-visible, .chip-close:focus-visible, .command-row:focus-visible { outline: 2px solid hsl(var(--ring)); outline-offset: 2px; }
  .chip-close { display: inline-flex; width: 24px; height: 24px; align-items: center; justify-content: center; border-radius: var(--radius-sm); }
  .chip-close:hover { background: hsl(var(--accent)); color: hsl(var(--foreground)); }
  .command-row { display: flex; width: 100%; min-height: 2.25rem; align-items: center; gap: .75rem; border-radius: var(--radius-sm); padding: .375rem .5rem; text-align: left; font-size: .875rem; }
  .command-row:hover, .command-row:focus-visible { background: hsl(var(--accent)); }
  @media (any-pointer: coarse) { .send-button, .command-row { min-height: 44px; } .send-button { min-width: 44px; } .chip-close { width: 44px; height: 44px; } }
</style>
