<script lang="ts">
  /**
   * Where the operator writes to Chatty: the field, who answers, what goes along (this page, mentions) and Send,
   * which is Stop while a request runs. Enter sends, Shift+Enter adds a line.
   *
   * `/` commands and `@` mentions share one suggestion list above the field. The focus stays in the field; arrows
   * move, Enter or Tab chooses, Escape closes. A textarea may not be a combobox (ARIA in HTML), so it is a textbox
   * with aria-controls and aria-activedescendant, and the one live line under it says what the list holds.
   */
  import { tick } from "svelte";
  import { fly, slide } from "svelte/transition";
  import type { ChattyStatus, Engine, Selection } from "#lib/api/chatty.ts";
  import { IconAction } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { motionMs } from "#lib/utils/motion.ts";
  import { isLocalCommand, parseSlash, slashMatches, SLASH_COMMANDS, type SlashCommand } from "./slash";
  import { activeMentions, insertMention, mentionMatches, mentionToken, removeMention, MAX_MENTIONS, MENTION_KIND_LABEL, type MentionCandidate } from "./mentions";
  import ModelPicker from "./ModelPicker.svelte";
  import ArrowUp from "@lucide/svelte/icons/arrow-up";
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
  /** The list's own height decides whether all commands show; when it scrolls, its foot says how many are below. */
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
  const said = $derived(blocked ?? standing);
  /** What the list's foot says; without options it is all there is to say. */
  const listNote = $derived(
    slashList.length ? (hiddenBelow ? `${hiddenBelow} more below` : "")
    : full ? `You can mention up to ${MAX_MENTIONS} things in one message.`
    : options.length ? (found.more ? `${found.more} more · keep typing to narrow it down` : "")
    : mentionsLoading ? "Loading what you can mention…"
    : "Nothing by that name.",
  );
  /** The live line says what changed (counts); how to use the list is the field's description, read once on focus. */
  const listStatus = $derived(
    !listOpen ? ""
    : options.length ? `${options.length}${found.more ? ` of ${options.length + found.more}` : ""} ${slashList.length ? (options.length === 1 ? "command" : "commands") : options.length === 1 ? "match" : "matches"}`
    : listNote,
  );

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
    // Escape closes the innermost layer first; only an otherwise unhandled Escape closes the panel.
    if (event.key === "Escape" && (listOpen || showHelp)) {
      event.preventDefault(); event.stopPropagation();
      if (listOpen) dismissedFor = draft; else onCloseHelp();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); submit(); }
  }
</script>

<div class="chatty-composer group/composer">
  {#if showHelp}
    <section class="chatty-help mb-2 overflow-y-auto rounded-xl bg-popover p-4 text-body shadow-pop" aria-labelledby="chatty-help-title" in:fly={{ y: 6, duration: motionMs(150) }}>
      <div class="flex items-center justify-between gap-2">
        <h3 id="chatty-help-title" class="font-semibold">Commands</h3>
        <IconAction label="Close the command list" size="sm" class="-mr-1.5 -mt-1.5" onclick={() => { onCloseHelp(); input?.focus(); }}><X /></IconAction>
      </div>
      <dl class="mt-1 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-body-sm">
        {#each SLASH_COMMANDS as command (command.name)}<dt class="font-mono">/{command.name}{command.args ? ` ${command.args}` : ""}</dt><dd class="text-muted-foreground">{command.description}</dd>{/each}
        <dt class="font-mono">@name</dt><dd class="text-muted-foreground">Point Chatty at a host, account, project, workflow or skill</dd>
      </dl>
    </section>
  {/if}
  {#if listOpen}
    <div class="mb-2 rounded-xl bg-popover shadow-pop" in:fly={{ y: 6, duration: motionMs(120) }}>
      {#if options.length}
        <ul bind:this={listEl} onscroll={measureList} id={listId} role="listbox" class="chatty-suggestions relative max-h-60 overflow-y-auto p-1.5" aria-label={slashList.length ? "Chatty commands" : "Things to mention"}>
          {#each options as option, i (option.key)}
            <!-- svelte-ignore a11y_click_events_have_key_events -- the field owns the keyboard (aria-activedescendant) -->
            <li id={`${uid}-option-${i}`} role="option" aria-selected={i === active} class={cn("flex min-h-9 cursor-pointer items-center gap-3 rounded-md px-2.5 py-1.5 text-body pointer-coarse:min-h-11", i === active ? "bg-accent" : "hover:bg-secondary")}
              onmousedown={(e) => e.preventDefault()} onclick={() => choose(option)}>
              <span class={cn("min-w-0 truncate", option.command ? "shrink-0 font-mono text-body-sm font-medium" : "font-medium")}>{option.primary}</span>
              <span class={cn("min-w-0 flex-1 truncate text-body-sm text-muted-foreground", !option.command && "text-right")}>{option.secondary}</span>
            </li>
          {/each}
        </ul>
      {/if}
      {#if listNote}<p class={cn("px-4 text-body-sm text-muted-foreground", options.length ? "border-t py-2" : "py-3")} aria-hidden="true">{listNote}</p>{/if}
    </div>
  {/if}

  <form class="chat-field" onsubmit={(e) => { e.preventDefault(); submit(); }}>
    {#if chosen.length}
      <div class="flex flex-wrap gap-1 px-1 pb-0.5 pt-1" transition:slide={{ duration: motionMs(120) }}>
        {#each chosen as mention (`${mention.kind}:${mention.id}`)}{@render chip(mention.label, `${MENTION_KIND_LABEL[mention.kind]} ${mention.label}`, `Remove the mention of ${mention.label}`, "Remove this mention", () => dropMention(mention))}{/each}
      </div>
    {/if}
    <!-- slop-ok: chat composer; grows with its content and sends on a key, unlike the form Textarea --><textarea bind:this={input} bind:value={draft} oninput={() => { onDraft(); trackCaret(); dismissedFor = null; }} onkeydown={fieldKeys} onkeyup={trackCaret} onclick={trackCaret} onselect={trackCaret}
      onblur={() => { if (listOpen) dismissedFor = draft; }}
      rows="1" maxlength="16000" aria-label="Message to Chatty" aria-autocomplete="list" aria-controls={options.length ? listId : undefined} aria-activedescendant={activeId}
      aria-describedby={`${uid}-keys`}
      placeholder={answering ? "Answer Chatty…" : "Ask Chatty…"}
      class="chat-input block max-h-48 min-h-9 w-full resize-none bg-transparent px-3 py-1.5 text-body-lg leading-6 outline-hidden [field-sizing:content] placeholder:text-muted-foreground pointer-coarse:py-2.5"></textarea>
    <div class="flex min-w-0 items-end gap-1">
      <div class="flex min-w-0 flex-1 flex-wrap items-center gap-1">
        <ModelPicker {engines} {selection} locked={selectionLocked} {onSelect} />
        {#if contextLabel}{@render chip(`On: ${contextLabel}`, contextLabel, `Don't send the page context (${contextLabel})`, "Don't send this page along", () => { onDropContext(); input?.focus(); }, "max-w-max grow basis-28")}{/if}
      </div>
      {#if stoppable || answering}
        <!-- While a change waits or Chatty asked something, that leads; stopping steps back. -->
        <Button variant={stoppable && !waiting && !applying ? "default" : "ghost"} size="icon" class="rounded-full" disabled={busy} onclick={onStop} aria-label="Stop Chatty's request" title="Stop Chatty's request"><Square class="h-3 w-3" fill="currentColor" aria-hidden="true" /></Button>
      {/if}
      {#if !stoppable}
        {@const send = answering ? "Send answer" : "Send message"}
        <Button type="submit" size="icon" class="rounded-full" aria-label={send} title={send} disabled={!canSend || !draft.trim()}><ArrowUp class="h-4 w-4" aria-hidden="true" /></Button>
      {/if}
    </div>
  </form>
  <span id={`${uid}-keys`} class="sr-only">Type / for commands or @ to mention something. In the list, up and down move, Enter or Tab chooses, Escape closes.</span>
  <!-- The one line that speaks: a blocked send and the state of the list. The keys show while somebody writes. -->
  <p class="min-h-5 px-3 pt-1 text-caption font-normal text-muted-foreground"><span aria-live="polite">{said ?? ""}<span class="sr-only">{listStatus}</span></span>{#if !said}<span class="opacity-0 transition-opacity duration-operator group-focus-within/composer:opacity-100 pointer-coarse:hidden" aria-hidden="true">Enter sends · / for commands · @ to point at something</span>{/if}</p>
</div>

<!-- A long name shortens before the chip moves to a line of its own. -->
{#snippet chip(text: string, title: string, label: string, hint: string, onclick: () => void, place = "max-w-full")}
  <span class={cn("inline-flex min-h-8 min-w-0 items-center rounded-full bg-secondary pl-3 pr-1 text-body-sm text-muted-foreground", place)}>
    <span class="min-w-0 truncate" {title}>{text}</span>
    <button type="button" class="ml-0.5 grid h-6 w-6 shrink-0 place-items-center rounded-full outline-hidden transition-colors hover:bg-background hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring" aria-label={label} title={hint} {onclick}><X class="h-3.5 w-3.5" aria-hidden="true" /></button>
  </span>
{/snippet}

<style>
  /* Short viewports: the lists scroll inside themselves instead of pushing the field off the screen. */
  .chatty-help { max-height: min(45vh, 24rem); }
  @media (max-height: 560px) { .chatty-suggestions { max-height: 9rem; } }
</style>
