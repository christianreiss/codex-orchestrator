<script lang="ts">
  /**
   * Chatty's composer: page-context and mention chips, an autosizing 16 px
   * field, the model chip and one Send button that turns into a labelled Stop
   * while a request is active. Enter sends and Shift+Enter adds a line
   * (assistant convention, documented in DESIGN.md).
   *
   * `/` commands and `@` mentions share one suggestion list. Focus stays in
   * the field (aria-activedescendant); arrows move, Enter or Tab chooses,
   * Escape dismisses. A textarea may not take role="combobox" (ARIA in HTML),
   * so the field is a textbox with aria-autocomplete, aria-controls and
   * aria-activedescendant, and the list's state is announced once through the
   * composer's single live line. The draft belongs to the panel's state owner.
   */
  import { tick } from "svelte";
  import type { ChattyStatus, Engine, Selection } from "#lib/api/chatty.ts";
  import { isLocalCommand, parseSlash, slashMatches, SLASH_COMMANDS, type SlashCommand } from "./slash";
  import { activeMentions, insertMention, mentionMatches, mentionToken, removeMention, MAX_MENTIONS, MENTION_KIND_LABEL, type MentionCandidate } from "./mentions";
  import ModelPicker from "./ModelPicker.svelte";
  import ArrowUp from "@lucide/svelte/icons/arrow-up";
  import FolderKanban from "@lucide/svelte/icons/folder-kanban";
  import Library from "@lucide/svelte/icons/library";
  import Server from "@lucide/svelte/icons/server";
  import UserRoundCog from "@lucide/svelte/icons/user-round-cog";
  import Waypoints from "@lucide/svelte/icons/waypoints";
  import MapPin from "@lucide/svelte/icons/map-pin";
  import Square from "@lucide/svelte/icons/square";
  import X from "@lucide/svelte/icons/x";

  type Props = {
    draft: string;
    input?: HTMLTextAreaElement;
    /** Mentions chosen from the list; the panel sends those still written in the draft. */
    mentions: MentionCandidate[];
    mentionCandidates: MentionCandidate[];
    mentionsLoading?: boolean;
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
    /** The conversation has not loaded (yet): nothing can be sent into it. */
    notLoaded?: boolean;
    /** A change waits for the operator's OK, or one is being applied: Stop steps back so the card leads. */
    waiting?: boolean;
    applying?: boolean;
    /** The pending proposal expired on the client clock; only Stop moves on. */
    expiredProposal?: boolean;
    onDraft: () => void;
    onSubmit: (text: string) => void;
    onStop: () => void;
    onDropContext: () => void;
    onMentionsWanted: () => void;
    onSelect: (engine: Engine | null, model: string | null) => void;
    onCloseHelp: () => void;
  };
  let {
    draft = $bindable(), input = $bindable(), mentions = $bindable(), mentionCandidates, mentionsLoading = false, contextLabel, canSend, stoppable, busy, answering,
    engines, selection, selectionLocked, showHelp, offline = false, notLoaded = false, waiting = false, applying = false, expiredProposal = false,
    onDraft, onSubmit, onStop, onDropContext, onMentionsWanted, onSelect, onCloseHelp,
  }: Props = $props();

  const uid = $props.id();
  const listId = `${uid}-suggestions`;
  let caret = $state(0);
  /** Escape hides the list for the draft it was shown for. */
  let dismissedFor = $state<string | null>(null);
  const slashList = $derived(dismissedFor === draft ? [] : slashMatches(draft));
  const token = $derived(slashList.length || dismissedFor === draft ? null : mentionToken(draft, caret));
  const chosen = $derived(activeMentions(draft, mentions));
  const full = $derived(chosen.length >= MAX_MENTIONS);
  const found = $derived(token && !full ? mentionMatches(token.query, mentionCandidates.filter((c) => !chosen.some((m) => m.kind === c.kind && m.id === c.id))) : { items: [], more: 0 });
  type Option = { key: string; primary: string; secondary: string; command?: SlashCommand; mention?: MentionCandidate };
  const options = $derived<Option[]>(slashList.length
    ? slashList.map((c) => ({ key: `c:${c.name}`, primary: `/${c.name}${c.args ? ` ${c.args}` : ""}`, secondary: c.description, command: c }))
    : found.items.map((m) => ({ key: `m:${m.kind}:${m.id}`, primary: m.label, secondary: m.detail ? `${MENTION_KIND_LABEL[m.kind]} · ${m.detail}` : MENTION_KIND_LABEL[m.kind], mention: m })));
  /** The list shows while there is something to say: options, loading, nothing found, or the mention limit. */
  const listOpen = $derived(options.length > 0 || !!token);
  let active = $state(0);
  /** The list's own height decides whether all commands show; when it scrolls, the footer says how many are below. */
  let listEl = $state<HTMLUListElement>();
  let hiddenBelow = $state(0);
  function measureList() {
    const el = listEl;
    if (!el) { hiddenBelow = 0; return; }
    const bottom = el.scrollTop + el.clientHeight;
    hiddenBelow = [...el.querySelectorAll<HTMLElement>("[role=option]")].filter((row) => row.offsetTop + row.offsetHeight / 2 > bottom).length;
  }
  $effect(() => { void options.length; void listEl; void tick().then(measureList); });
  $effect(() => { void options.length; void token?.query; active = 0; });
  const activeId = $derived(options.length ? `${uid}-option-${Math.min(active, options.length - 1)}` : undefined);
  $effect(() => { if (token) onMentionsWanted(); });

  /** Why Enter cannot send right now; shown only after a blocked attempt, so the draft is never lost silently. */
  const blockedReason = $derived(
    notLoaded ? "The conversation hasn't loaded yet. Your draft stays here."
    : offline ? "Chatty can't reach an AI right now. Your draft stays here."
    : waiting && expiredProposal ? "The proposal expired. Stop the request to ask again."
    : waiting ? "Decide on the change above first, or stop the request."
    : stoppable ? "Chatty is still working. Wait for the answer or stop it."
    : null,
  );
  let blocked = $state<string | null>(null);
  $effect(() => { void draft; blocked = null; });
  /** An expired proposal blocks everything but Stop: say so without waiting for a keypress. */
  const standing = $derived(waiting && expiredProposal ? blockedReason : null);
  // The live line says what changed (counts); how to use the list is the field's description, read once on focus.
  const kindIcon = { host: Server, account: UserRoundCog, project: FolderKanban, workflow: Waypoints, skill: Library } as const;
  const listStatus = $derived(
    !listOpen ? ""
    : slashList.length ? `${slashList.length} ${slashList.length === 1 ? "command" : "commands"}`
    : full ? `You can mention up to ${MAX_MENTIONS} things in one message.`
    : options.length ? `${options.length}${found.more ? ` of ${options.length + found.more}` : ""} ${options.length === 1 ? "match" : "matches"}`
    : mentionsLoading ? "Loading what you can mention…"
    : "Nothing to mention by that name.",
  );

  function autosize() {
    if (!input) return;
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight, 205)}px`;
  }
  $effect(() => { void draft; void tick().then(autosize); });
  function trackCaret() { caret = input?.selectionStart ?? draft.length; }

  async function chooseCommand(command: SlashCommand) {
    if (command.args && !command.args.startsWith("[")) {
      draft = `/${command.name} `; onDraft();
      await tick(); input?.focus(); trackCaret();
      return;
    }
    onSubmit(`/${command.name}`);
  }
  async function chooseMention(mention: MentionCandidate) {
    if (!token) return;
    const next = insertMention(draft, token, mention.label);
    draft = next.text; onDraft();
    mentions = [...chosen, mention];
    await tick();
    input?.focus(); input?.setSelectionRange(next.caret, next.caret); caret = next.caret;
  }
  function choose(option: Option | undefined) {
    if (option?.command) void chooseCommand(option.command);
    else if (option?.mention) void chooseMention(option.mention);
  }
  function dropMention(mention: MentionCandidate) {
    draft = removeMention(draft, mention); onDraft();
    mentions = chosen.filter((m) => m !== mention);
    input?.focus();
  }
  function submit() {
    // A bare unique command prefix ("/sta") runs that command.
    const bare = /^\/[a-z]*$/i.test(draft.trim()) ? slashMatches(draft.trim()) : [];
    if (bare.length === 1 && bare[0]!.name !== draft.trim().slice(1)) return void chooseCommand(bare[0]!);
    if (!draft.trim()) return;
    // Only panel commands and command typos act while nothing can be sent; prompt templates are messages.
    const command = parseSlash(draft);
    if (!canSend && blockedReason && !isLocalCommand(draft) && command?.kind !== "error") { blocked = blockedReason; return; }
    onSubmit(draft);
  }
  function fieldKeys(event: KeyboardEvent) {
    if (options.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      active = (active + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length;
      void tick().then(() => document.getElementById(activeId ?? "")?.scrollIntoView({ block: "nearest" }));
      return;
    }
    if (options.length && ((event.key === "Tab" && !event.shiftKey) || (event.key === "Enter" && !event.shiftKey && !event.isComposing)) && !(slashList.length && event.key === "Enter" && slashList.some((c) => `/${c.name}` === draft.trim()) && active === 0)) {
      event.preventDefault();
      choose(options[active]);
      return;
    }
    // Escape closes the innermost layer first; only an otherwise unhandled Escape minimizes the panel.
    if (event.key === "Escape" && (listOpen || showHelp)) {
      event.preventDefault(); event.stopPropagation();
      if (listOpen) dismissedFor = draft; else onCloseHelp();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); submit(); }
  }
</script>

<div class="chatty-composer shrink-0 border-t bg-background p-3">
  {#if showHelp}
    <section class="chatty-help mb-2 overflow-y-auto rounded-lg border bg-card p-3 text-body-sm" aria-labelledby="chatty-help-title">
      <div class="flex items-center justify-between gap-2">
        <h3 id="chatty-help-title" class="font-semibold">Commands</h3>
        <button type="button" class="chatty-icon-button" aria-label="Close the command list" onclick={() => { onCloseHelp(); input?.focus(); }}><X size={16} /></button>
      </div>
      <dl class="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
        {#each SLASH_COMMANDS as command (command.name)}<dt class="font-mono">/{command.name}{command.args ? ` ${command.args}` : ""}</dt><dd class="text-muted-foreground">{command.description}</dd>{/each}
        <dt class="font-mono">@name</dt><dd class="text-muted-foreground">Point Chatty at a host, account, project, workflow or skill</dd>
      </dl>
      <p class="mt-2 text-caption text-muted-foreground">Commands that only change the panel never reach the AI. The others send an ordinary question.</p>
    </section>
  {/if}
  {#if listOpen}
    <div class="chatty-suggestions mb-2 rounded-lg border bg-popover shadow-pop">
      {#if options.length}
        <ul bind:this={listEl} onscroll={measureList} id={listId} role="listbox" class="relative max-h-56 overflow-y-auto p-1" aria-label={slashList.length ? "Chatty commands" : "Things to mention"}>
          {#each options as option, i (option.key)}
            <!-- svelte-ignore a11y_click_events_have_key_events -- the field owns the keyboard (aria-activedescendant) -->
            <li id={`${uid}-option-${i}`} role="option" aria-selected={i === active} class="suggestion-row" class:active={i === active}
              onmousedown={(e) => e.preventDefault()} onclick={() => choose(option)}>
              <span class="min-w-0 truncate {option.command ? 'font-mono font-medium' : 'font-medium'}">{option.primary}</span>
              <span class="min-w-0 flex-1 truncate text-muted-foreground {option.command ? 'text-left' : 'text-right'}">{option.secondary}</span>
            </li>
          {/each}
        </ul>
      {/if}
      <p class="border-t px-3 py-1.5 text-caption text-muted-foreground {options.length ? '' : 'border-t-0'}" class:keys-hint={(slashList.length > 0 && !hiddenBelow) || (options.length > 0 && !slashList.length && !found.more)} aria-hidden="true">
        {#if slashList.length}{#if hiddenBelow}<span>{hiddenBelow} more below</span>{/if}<span class="keys-only">{hiddenBelow ? " · " : ""}↑↓ to move · Enter to choose · Esc to close</span>
        {:else if full}You can mention up to {MAX_MENTIONS} things in one message.
        {:else if options.length}{#if found.more}{found.more} more · keep typing to narrow it down{:else}↑↓ to move · Enter to choose · Esc to close{/if}
        {:else if mentionsLoading}Loading what you can mention…
        {:else}Nothing by that name. Hosts, accounts, projects, workflows and skills can be mentioned.{/if}
      </p>
    </div>
  {/if}
  <form class="composer-box rounded-lg border border-input focus-within:border-ring {offline ? 'bg-muted' : 'bg-card'}" onsubmit={(e) => { e.preventDefault(); submit(); }}>
    {#if contextLabel || chosen.length}
      <div class="flex min-w-0 flex-wrap gap-1.5 px-2 pt-2">
        {#if contextLabel}
          <span class="chip">
            <MapPin size={14} class="shrink-0" aria-hidden="true" />
            <span class="min-w-0 truncate" title={contextLabel}>On: {contextLabel}</span>
            <button type="button" class="chip-close" aria-label={`Don't send the page context (${contextLabel})`} title="Don't send this page as context" onclick={() => { onDropContext(); input?.focus(); }}><X size={14} aria-hidden="true" /></button>
          </span>
        {/if}
        {#each chosen as mention (`${mention.kind}:${mention.id}`)}
          {@const KindIcon = kindIcon[mention.kind]}
          <span class="chip" title={`${MENTION_KIND_LABEL[mention.kind]}: ${mention.label}`}>
            <KindIcon size={14} class="shrink-0" aria-hidden="true" />
            <span class="min-w-0 truncate" title={`${MENTION_KIND_LABEL[mention.kind]} ${mention.label}`}><span class="sr-only">{MENTION_KIND_LABEL[mention.kind]} </span>{mention.label}</span>
            <button type="button" class="chip-close" aria-label={`Remove the mention of ${mention.label}`} title="Remove this mention" onclick={() => dropMention(mention)}><X size={14} aria-hidden="true" /></button>
          </span>
        {/each}
      </div>
    {/if}
    <!-- slop-ok: chat composer; grows with its content and sends on a key, unlike the form Textarea --><textarea bind:this={input} bind:value={draft} oninput={() => { onDraft(); trackCaret(); dismissedFor = null; }} onkeydown={fieldKeys} onkeyup={trackCaret} onclick={trackCaret} onselect={trackCaret}
      onblur={() => { if (listOpen) dismissedFor = draft; }}
      rows="1" maxlength="16000" aria-label="Message to Chatty" aria-autocomplete="list" aria-controls={options.length ? listId : undefined} aria-activedescendant={activeId}
      aria-describedby={`${uid}-keys`}
      placeholder={answering ? "Answer Chatty…" : "Ask Chatty…"}
      class="chatty-field block w-full min-w-0 resize-none bg-transparent px-3 py-2 placeholder:text-muted-foreground focus-visible:outline-hidden"></textarea><!-- slop-ok: the surrounding composer box shows focus-within -->
    <div class="flex min-w-0 items-center justify-between gap-2 px-1 pb-1">
      <ModelPicker {engines} {selection} locked={selectionLocked} {onSelect} />
      <div class="flex items-center gap-1.5">
        {#if stoppable}
          <button type="button" class="send-button stop" class:quiet={waiting || applying} disabled={busy} onclick={onStop} aria-label="Stop Chatty's request">
            <!-- While a change waits, "Stop" alone sits too close to the card's own confirm ("Stop Carolina"). -->
            <Square size={14} fill="currentColor" aria-hidden="true" /><span>{waiting ? "Stop Chatty's request" : "Stop"}</span>
          </button>
        {:else}
          {#if answering}
            <!-- Chatty asked something: answering continues the request, Stop ends it. -->
            <button type="button" class="send-button stop quiet" disabled={busy} onclick={onStop} aria-label="Stop Chatty's request"><Square size={14} fill="currentColor" aria-hidden="true" /><span>Stop</span></button>
          {/if}
          <button type="submit" class="send-button" aria-label={answering ? "Send answer" : "Send message"} disabled={!canSend || !draft.trim()}><ArrowUp size={16} aria-hidden="true" /></button>
        {/if}
      </div>
    </div>
  </form>
  <!-- The composer's one announcement channel: blocked sends and the suggestion list's state. -->
  <span id={`${uid}-keys`} class="sr-only">Type / for commands or @ to mention something. In the list, up and down move, Enter or Tab chooses, Escape closes.</span>
  <p class="text-caption text-muted-foreground {blocked || standing ? 'mt-1.5' : ''}" aria-live="polite">{blocked ?? standing ?? ""}<span class="sr-only">{listStatus}</span></p>
</div>

<style>
  .chatty-field { font-size: 1rem; line-height: 1.6; max-height: 205px; }
  .composer-box:focus-within { box-shadow: 0 0 0 1px hsl(var(--ring)); }
  .send-button { display: inline-flex; white-space: nowrap; flex-shrink: 0; min-width: 36px; min-height: 36px; align-items: center; justify-content: center; gap: .375rem; border-radius: var(--radius-sm); background: hsl(var(--primary)); color: hsl(var(--primary-foreground)); font-size: .875rem; font-weight: 500; transition: background-color var(--dur, .12s), opacity var(--dur, .12s); }
  .send-button:hover:not(:disabled) { background: hsl(var(--primary) / .9); }
  /* Disabled without opacity (ACC-2): a muted button with a legible glyph and a visible edge. */
  .send-button:disabled { cursor: not-allowed; background: hsl(var(--muted)); color: hsl(var(--muted-foreground)); box-shadow: inset 0 0 0 1px hsl(var(--input)); }
  .send-button.stop { padding: 0 .75rem; background: hsl(var(--foreground)); color: hsl(var(--background)); }
  .send-button.stop:hover:not(:disabled) { background: hsl(var(--foreground) / .85); }
  .send-button.stop.quiet { background: transparent; color: hsl(var(--foreground)); box-shadow: inset 0 0 0 1px hsl(var(--input)); }
  .send-button.stop.quiet:hover:not(:disabled) { background: hsl(var(--accent)); }
  .send-button:focus-visible, .chip-close:focus-visible { outline: 2px solid hsl(var(--ring)); outline-offset: 2px; }
  .chip { display: inline-flex; min-width: 0; max-width: 100%; align-items: center; gap: .25rem; border-radius: var(--radius-sm); background: hsl(var(--muted)); padding: .125rem .125rem .125rem .5rem; font-size: .75rem; line-height: 1rem; color: hsl(var(--muted-foreground)); }
  /* 24 px for a mouse. On coarse pointers the button itself is 44 px and the chip grows with it, so the
     hit area never reaches over the neighbouring chip or the field (ACC-3; no pseudo-element). */
  .chip-close { display: inline-flex; flex-shrink: 0; width: 24px; height: 24px; align-items: center; justify-content: center; border-radius: var(--radius-sm); }
  @media (any-pointer: coarse) { .chip-close { width: 44px; height: 44px; } .chip { padding-block: 0; } }
  .chip-close:hover { background: hsl(var(--accent)); color: hsl(var(--foreground)); }
  .suggestion-row { display: flex; width: 100%; min-height: 2.25rem; cursor: pointer; align-items: center; gap: .75rem; border-radius: var(--radius-sm); padding: .375rem .5rem; font-size: .875rem; }
  .suggestion-row:hover, .suggestion-row.active { background: hsl(var(--accent)); color: hsl(var(--accent-foreground)); }
  .suggestion-row.active { box-shadow: inset 2px 0 0 hsl(var(--primary)); }
  /* Short viewports: the command list scrolls inside itself instead of pushing the field off screen. */
  .chatty-help { max-height: min(45vh, 20rem); }
  @media (max-height: 560px) { .chatty-suggestions ul { max-height: 9rem; } }
  @media (any-pointer: coarse) { .send-button, .suggestion-row { min-height: 44px; } .send-button { min-width: 44px; } }
  /* Keyboard hints mean nothing to a finger. */
  @media (pointer: coarse) { .keys-hint, .keys-only { display: none; } }
</style>
