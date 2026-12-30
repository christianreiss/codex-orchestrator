<script lang="ts">
  /**
   * A document beside the conversation: its preview or source, its versions, and editing. A page or app a model
   * wrote is never put into this page: it runs in a frame with an opaque origin, kept from the network as far as the browser can.
   */
  import Copy from "@lucide/svelte/icons/copy";
  import Check from "@lucide/svelte/icons/check";
  import Download from "@lucide/svelte/icons/download";
  import Mic from "@lucide/svelte/icons/mic";
  import MicOff from "@lucide/svelte/icons/mic-off";
  import Pencil from "@lucide/svelte/icons/pencil";
  import RadioTower from "@lucide/svelte/icons/radio-tower";
  import X from "@lucide/svelte/icons/x";
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { tick, untrack } from "svelte";
  import { MediaQuery } from "svelte/reactivity";
  import { toast } from "svelte-sonner";
  import { DraftGuard, IconAction, SegmentedControl, StateBlock } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { ApiError } from "#lib/api/client.ts";
  import { chatApi, chatKeys, downloadUrl, viewUrl } from "#lib/api/chat.ts";
  import { DOCUMENT_LABELS, documentLanguage, isolated, sealsPreview } from "#lib/chat/files.ts";
  import { PANEL_MIN, panelWidth } from "#lib/chat/parts.ts";
  import { askDiscard } from "#lib/utils/discard.svelte.ts";
  import { copyTextToClipboard } from "#lib/utils/copy-text.ts";
  import { formatDateTime } from "#lib/utils/format.ts";
  import ChatMarkdown from "./ChatMarkdown.svelte";
  import CodeView from "./CodeView.svelte";
  import SaveToProject from "./SaveToProject.svelte";
  import { chatUi, offered } from "./state.svelte.ts";
  import { muteVoice, voice } from "./voice.svelte.ts";
  import { authStore } from "#lib/stores/auth.ts";

  type Props = { open: { conversation: string; id: string; version: number | null }; latestKnown: number; available: number };
  let { open, latestKnown, available }: Props = $props();
  const qc = useQueryClient();
  const narrow = new MediaQuery("max-width: 1023px");

  // A card of the newest version follows what comes after it.
  const chosen = $derived(open.version && open.version < latestKnown ? open.version : null);
  const query = createQuery(() => ({ queryKey: chatKeys.document(open.id, chosen), queryFn: () => chatApi.document(open.id, chosen), retry: false }));
  const doc = $derived(query.data);
  const latest = $derived(Math.max(latestKnown, ...(doc?.versions.map((v) => v.version) ?? [])));
  const old = $derived(!!doc && doc.version < latest);
  $effect(() => { if (!chosen && doc && latestKnown > doc.version) untrack(() => void query.refetch()); });

  let mode = $state<"preview" | "source">("preview");
  let draft = $state<{ base: number; text: string; original: string } | null>(null);
  const dirty = $derived(!!draft && draft.text !== draft.original);
  $effect(() => { chatUi.unsaved = dirty; return () => { chatUi.unsaved = false; }; });
  const sure = async () => !dirty || (await askDiscard("Discard your changes to this document?"));

  let saving = $state(false);
  let problem = $state("");
  let conflict = $state(false);
  async function put(base: number, content: string) {
    saving = true;
    problem = "";
    conflict = false;
    try {
      const saved = await chatApi.saveDocument(open.id, base, content);
      qc.setQueryData(chatKeys.document(open.id, null), saved);
      draft = null;
      chatUi.document = { ...open, version: null };
      void qc.invalidateQueries({ queryKey: chatKeys.all });
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) conflict = true;
      else problem = `Not saved: ${cause instanceof Error ? cause.message : "the server refused"}`;
    }
    saving = false;
  }
  function edit() {
    if (!doc) return;
    draft = { base: doc.version, text: doc.content, original: doc.content };
    problem = "";
    conflict = false;
  }
  function stopEditing() { draft = null; conflict = false; problem = ""; }
  async function loadNewest() {
    stopEditing();
    chatUi.document = { ...open, version: null };
    await qc.invalidateQueries({ queryKey: ["chat", "document", open.id] });
    await qc.invalidateQueries({ queryKey: chatKeys.conversation(open.conversation) });
  }
  async function show(version: number) {
    if (!(await sure())) return;
    stopEditing();
    chatUi.document = { ...open, version: version === latest ? null : version };
  }

  let section = $state<HTMLElement>();
  async function close() {
    if (!(await sure())) return;
    offered.add(open.id);
    const back = chatUi.opener;
    chatUi.document = chatUi.opener = null;
    // The conversation takes the keyboard again only once it is no longer covered.
    await tick();
    if (back?.isConnected) back.focus({ preventScroll: true });
  }
  // Covering the page, it takes the keyboard; beside the conversation the reader stays where they are.
  $effect(() => {
    if (narrow.current) untrack(() => section?.focus({ preventScroll: true }));
  });
  function onkeydown(event: KeyboardEvent) {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    if (draft) void sure().then((yes) => yes && stopEditing());
    else void close();
  }

  // --- the frame ---------------------------------------------------------------
  let started = $state<string | null>(null);
  const frameKey = $derived(doc ? `${doc.id}:${doc.version}` : "");

  let copied = $state(false);
  async function copy() {
    if (!(await copyTextToClipboard(draft?.text ?? doc!.content))) { toast.error("Copy failed"); return; }
    copied = true;
    setTimeout(() => (copied = false), 2000);
  }

  // --- width ---------------------------------------------------------------------
  const WIDTH_KEY = "iris.chat.panel";
  let wanted = $state<number | null>((() => { try { return Number(localStorage.getItem(WIDTH_KEY)) || null; } catch { return null; } })());
  const width = $derived(panelWidth(wanted, available));
  let dragging = $state(false);
  function resize(next: number) {
    wanted = panelWidth(next, available);
    try { localStorage.setItem(WIDTH_KEY, String(wanted)); } catch { /* kept for this visit only */ }
  }
  function drag(event: PointerEvent) {
    if (!dragging) return;
    resize(section!.getBoundingClientRect().right - event.clientX);
  }
  function arrows(event: KeyboardEvent) {
    const next = event.key === "ArrowLeft" ? width + 32 : event.key === "ArrowRight" ? width - 32 : event.key === "Home" ? available : event.key === "End" ? PANEL_MIN : null;
    if (next === null) return;
    event.preventDefault();
    resize(next);
  }
  const format = $derived(doc ? documentLanguage(doc.kind, doc.language) : "");
</script>

<DraftGuard {dirty} />

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -- Escape closes it -->
<section bind:this={section} tabindex="-1" aria-label={doc?.title ?? "Document"} {onkeydown}
  class="relative flex min-h-0 min-w-0 flex-col bg-background outline-hidden max-lg:fixed max-lg:inset-0 max-lg:z-40 max-lg:pb-[env(safe-area-inset-bottom)] max-lg:pt-[env(safe-area-inset-top)] lg:shrink-0 lg:border-l"
  style:width={narrow.current ? undefined : `${width}px`}>
  {#if !narrow.current}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -- a separator that moves is a widget -->
    <div role="separator" tabindex="0" aria-orientation="vertical" aria-label="Width of the document" aria-valuenow={width} aria-valuemin={PANEL_MIN} aria-valuemax={Math.max(PANEL_MIN, available - PANEL_MIN)}
      class="absolute inset-y-0 -left-1.5 z-10 w-3 cursor-col-resize touch-none outline-hidden after:absolute after:inset-y-0 after:left-[5px] after:w-0.5 hover:after:bg-border focus-visible:after:bg-primary"
      onpointerdown={(event) => { dragging = true; event.currentTarget.setPointerCapture(event.pointerId); event.preventDefault(); }} onpointermove={drag} onpointerup={() => (dragging = false)} onpointercancel={() => (dragging = false)} onkeydown={arrows}></div>
  {/if}

  <header class="flex min-h-13 shrink-0 items-center gap-2 border-b px-3">
    <div class="min-w-0 flex-1">
      <h2 class="truncate text-h3">{doc?.title ?? "Document"}</h2>
      {#if doc}<p class="truncate text-caption text-muted-foreground">{DOCUMENT_LABELS[doc.kind]}</p>{/if}
    </div>
    {#if doc && $authStore.can("agent_messaging.manage")}
      <IconAction label="Give to an agent" blocked={dirty ? "save your changes first" : undefined} onclick={() => (chatUi.handover = { conversation: open.conversation, id: doc.id, version: doc.version, title: doc.title })}><RadioTower aria-hidden="true" /></IconAction>
    {/if}
    {#if doc && !draft}
      <IconAction label="Edit" onclick={edit} blocked={old ? "restore this version first" : undefined}><Pencil aria-hidden="true" /></IconAction>
    {/if}
    {#if doc}
      <IconAction label={copied ? "Copied" : "Copy"} onclick={copy}>{#if copied}<Check aria-hidden="true" />{:else}<Copy aria-hidden="true" />{/if}</IconAction>
      {#if doc.kind === "markdown"}
        <DropdownMenu.Root>
          <DropdownMenu.Trigger class="grid h-9 w-9 shrink-0 place-items-center rounded-md text-muted-foreground outline-hidden hover:bg-secondary hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:h-11 pointer-coarse:w-11" aria-label="Download" title="Download"><Download class="h-4 w-4" aria-hidden="true" /></DropdownMenu.Trigger>
          <DropdownMenu.Content align="end" class="w-40">
            {#each [["source", "Markdown"], ["docx", "Word"], ["pdf", "PDF"]] as const as [as, label] (as)}
              <DropdownMenu.Item>
                {#snippet child({ props })}<a {...props} href={downloadUrl(doc.id, doc.version, as)} download>{label}</a>{/snippet}
              </DropdownMenu.Item>
            {/each}
          </DropdownMenu.Content>
        </DropdownMenu.Root>
      {:else}
        <IconAction label="Download" href={downloadUrl(doc.id, doc.version, "source")}><Download aria-hidden="true" /></IconAction>
      {/if}
    {/if}
    <IconAction label="Close the document" onclick={() => void close()}><X aria-hidden="true" /></IconAction>
  </header>

  <!-- Covering the page, it hides the talk view: the microphone stays on, and this says so. -->
  {#if narrow.current && voice.run?.mode === "talk" && !voice.run.broken}
    <div class="flex shrink-0 items-center gap-2 border-b bg-accent px-3 py-1.5 text-body-sm text-accent-foreground">
      <span class="min-w-0 flex-1" role="status">{voice.run.muted ? "Talk is on, microphone muted" : "Talk is on, listening"}</span>
      <Button variant="outline" size="sm" class="pointer-coarse:min-h-11" aria-pressed={voice.run.muted} onclick={() => muteVoice(!voice.run?.muted)}>
        {#if voice.run.muted}<MicOff class="h-4 w-4" aria-hidden="true" />{:else}<Mic class="h-4 w-4" aria-hidden="true" />{/if}Mute
      </Button>
    </div>
  {/if}

  {#if query.isError && !doc}
    <div class="p-3"><StateBlock state="error" message="Could not load the document" cause={query.error} onRetry={() => void query.refetch()} /></div>
  {:else if !doc}
    <div class="p-3"><StateBlock state="loading" message="Loading the document" rows={6} tail={false} /></div>
  {:else}
    <div class="flex shrink-0 flex-wrap items-center gap-2 px-3 py-2">
      {#if !draft && doc.kind !== "code"}
        <SegmentedControl label="View" value={mode} options={[{ value: "preview", label: "Preview" }, { value: "source", label: "Source" }]} onChange={(next) => (mode = next)} />
      {/if}
      {#if !draft}<SaveToProject conversation={open.conversation} id={doc.id} version={doc.version} />{/if}
      {#if doc.versions.length > 1}
        <SimpleSelect aria-label="Version" class="ml-auto w-auto" value={String(doc.version)} onValueChange={(next) => void show(Number(next))}
          options={[...doc.versions].sort((a, b) => b.version - a.version).map((v) => ({ value: String(v.version), label: `Version ${v.version} · ${v.by === "user" ? "you" : "assistant"} · ${formatDateTime(v.created_at, { zone: false })}` }))} />
      {/if}
    </div>
    {#if old && !draft}
      <div class="mx-3 mb-2 flex flex-wrap items-center gap-2 rounded-lg bg-muted px-3 py-2 text-body-sm">
        <span class="min-w-0 flex-1">This is an older version.</span>
        <Button size="sm" variant="outline" disabled={saving} onclick={async () => { const content = doc.content; const now = await chatApi.document(open.id, null); await put(now.version, content); }}>Restore</Button>
      </div>
    {/if}
    {#if problem && !draft}<p class="px-3 pb-2 text-body-sm text-destructive" role="alert">{problem}</p>{/if}

    {#if draft}
      <form class="flex min-h-0 flex-1 flex-col gap-2 px-3 pb-3" onsubmit={(event) => { event.preventDefault(); void put(draft!.base, draft!.text); }}>
        <Textarea {@attach (node: HTMLElement) => node.focus()} aria-label="Source of the document" bind:value={draft.text} class="min-h-0 flex-1 resize-none font-mono text-body-sm" spellcheck={doc.kind === "markdown"} />
        {#if conflict}
          <div class="space-y-2 rounded-lg bg-warning-muted px-3 py-2 text-body-sm text-warning-muted-foreground" role="alert">
            <p>This document changed while you were editing. Your text is still here; copy it if you want to keep it.</p>
            <Button type="button" size="sm" variant="outline" onclick={() => void loadNewest()}>Load the new version</Button>
          </div>
        {/if}
        {#if problem}<p class="text-body-sm text-destructive" role="alert">{problem}</p>{/if}
        <div class="flex shrink-0 justify-end gap-2">
          <Button type="button" variant="ghost" onclick={() => void sure().then((yes) => yes && stopEditing())}>Cancel</Button>
          <Button type="submit" disabled={saving || !dirty}>Save changes</Button>
        </div>
      </form>
    {:else if mode === "source" || doc.kind === "code"}
      <CodeView text={doc.content} language={format} label="Source" class="mx-3 mb-3 min-h-0 flex-1" />
    {:else if isolated(doc.kind)}
      {#if !doc.trusted && started !== frameKey}
        <div class="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <p class="max-w-sm text-body text-muted-foreground">A web page, a search or an agent had a say in this conversation, so this preview starts only when you do it.{sealsPreview() ? "" : " This browser cannot keep it offline: it may open a connection and send out what is written in it."}</p>
          <Button onclick={() => (started = frameKey)}>Start preview</Button>
        </div>
      {:else}
        {#key frameKey}
          <iframe title={`Preview of ${doc.title}`} src={viewUrl(doc.id, doc.version)} sandbox="allow-scripts" referrerpolicy="no-referrer" class={["min-h-0 w-full flex-1 border-t bg-white", dragging && "pointer-events-none"]}></iframe>
        {/key}
      {/if}
    {:else}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -- a box that scrolls must be reachable by keyboard -->
      <div class="min-h-0 flex-1 overflow-y-auto px-4 pb-6 pt-1 text-body-lg outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring" tabindex="0" role="region" aria-label="Preview"><ChatMarkdown text={doc.content} /></div>
    {/if}
  {/if}
</section>
