<script lang="ts">
  /**
   * Chatty: the single state owner (queries, SSE stream, draft, reading
   * position) for one panel that CSS docks (>= 1440 px), floats (768-1439 px)
   * or turns into a full-screen phone sheet. The panel is non-modal except on
   * phones, so the page stays usable while Chatty helps with it.
   */
  import { toStore } from "svelte/store";
  import { onMount, tick, untrack } from "svelte";
  import { page } from "$app/state";
  import { goto } from "$app/navigation";
  import { base } from "$app/paths";
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { authStore } from "$lib/stores/auth";
  import type { Capability } from "$lib/auth/capabilities";
  import { pageLabel } from "$lib/stores/page-label";
  import { getBreadcrumbs } from "$lib/nav";
  import { api, ApiError } from "$lib/api/client";
  import { chattyKeys, fetchChattyStatus, fetchChattySession, chattyContext, type ChattyDecision, type ChattyEvent, type Engine } from "$lib/api/chatty";
  import * as DropdownMenu from "$lib/components/ui/dropdown-menu";
  import { isPlainClick, latestAnswerId } from "./elements";
  import { chattyDock as dock, draftKey, loadDraft, saveDraft } from "./dock.svelte";
  import { cardStateOf, isLive, phaseOf, previewOf, reasonText, retryText, stateCaption, timeline, turnMeta, turns } from "./presentation";
  import MessageFrame from "$lib/components/portal/MessageFrame.svelte";
  import { Button } from "$lib/components/ui/button";
  import RotateCcw from "@lucide/svelte/icons/rotate-ccw";
  import { engineLabel, isEngine } from "$lib/constants/engines";
  import { parseSlash } from "./slash";
  import { mentionPayload, type MentionCandidate } from "./mentions";
  import { ProposalCards } from "./proposals.svelte";
  import { fetchHosts, fetchProjects, fetchSkills } from "$lib/api/quicksearch";
  import { accountsApi } from "$lib/api/accounts";
  import { workflowsApi } from "$lib/api/workflows";
  import ChattyMascot, { type MascotPose } from "./ChattyMascot.svelte";
  import ChattyStarters from "./ChattyStarters.svelte";
  import ChattyMessage from "./ChattyMessage.svelte";
  import ActivityRun from "./ActivityRun.svelte";
  import ChangeCard from "./ChangeCard.svelte";
  import ChattyComposer from "./ChattyComposer.svelte";
  import ArrowDown from "@lucide/svelte/icons/arrow-down";
  import CircleAlert from "@lucide/svelte/icons/circle-alert";
  import CircleHelp from "@lucide/svelte/icons/circle-help";
  import Ellipsis from "@lucide/svelte/icons/ellipsis";
  import Maximize2 from "@lucide/svelte/icons/maximize-2";
  import Minimize2 from "@lucide/svelte/icons/minimize-2";
  import Minus from "@lucide/svelte/icons/minus";
  import Settings from "@lucide/svelte/icons/settings";
  import Square from "@lucide/svelte/icons/square";
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import Check from "@lucide/svelte/icons/check";
  import Undo2 from "@lucide/svelte/icons/undo-2";

  const qc = useQueryClient();
  let draft = $state("");
  let draftRevision = 0;
  let busy = $state(false);
  let error = $state("");
  let showHelp = $state(false);
  let older = $state<ChattyEvent[]>([]);
  let olderGeneration = $state(0);
  let input = $state<HTMLTextAreaElement>();
  let heading = $state<HTMLHeadingElement>();
  let launcher = $state<HTMLButtonElement>();
  let bottom = $state<HTMLDivElement>();
  let timelineEl = $state<HTMLDivElement>();
  let followingLatest = $state(true);
  let unreadOutput = $state(false);
  let decisions = $state<Record<string, { busy?: boolean; error?: string }>>({});
  let contextDroppedFor = $state<string | null>(null);
  let retryMessage = $state<{ id: string; text: string; generation: number; context: ReturnType<typeof chattyContext> | null } | null>(null);
  let clock = $state(Date.now());
  let mentions = $state<MentionCandidate[]>([]);
  const proposals = new ProposalCards();
  /** Clear asks once while a request (and maybe a change) is still running. */
  let confirmClear = $state(false);

  const can = $derived($authStore.can("chatty.use"));
  // No polling (idle-network guard): a request started in another tab of this browser arrives over a
  // BroadcastChannel; one started elsewhere shows when this tab regains focus.
  const status = createQuery(toStore(() => ({ queryKey: [...chattyKeys.status, $authStore.user?.id], queryFn: fetchChattyStatus, enabled: can, retry: false, refetchOnWindowFocus: true })));
  /** An active run keeps the session and its stream alive while the panel is closed, so the launcher stays honest. */
  let watching = $state(false);
  const session = createQuery(toStore(() => ({ queryKey: [...chattyKeys.session, $authStore.user?.id], queryFn: () => fetchChattySession(), enabled: (dock.open || watching) && can, retry: false })));
  const ready = $derived(!!$status.data?.ready);
  const active = $derived($session.data?.active ?? null);
  const phase = $derived(phaseOf(active));
  $effect(() => { watching = !!active || !!$status.data?.active; });
  const selectionLocked = $derived(busy || !!active || !$session.data);
  const events = $derived([...($session.data?.generation === olderGeneration ? older : []), ...($session.data?.events ?? [])].filter((e, i, a) => a.findIndex((x) => x.id === e.id) === i));
  const items = $derived(timeline(events));
  const chatTurns = $derived(turns(items));
  /** The strip only offers the pending card while its buttons are out of view. */
  const pendingCard = $derived.by(() => {
    const card = [...items].reverse().find((i) => i.type === "action" && cardStateOf(i.event, i.results, active) === "pending");
    return card?.type === "action" ? card : null;
  });
  /** The card's own clock already shows it expired; the server ends the run shortly after. */
  const pendingExpired = $derived(!!pendingCard?.event.body.expires_at && Date.parse(pendingCard.event.body.expires_at) <= clock);
  const pendingCardId = $derived(pendingCard && !pendingExpired ? `chatty-action-${pendingCard.event.body.id}` : null);
  /** While an approved change is being applied, its card shows the progress; no second "Working…" line. */
  const applying = $derived(items.some((i) => i.type === "action" && cardStateOf(i.event, i.results, active) === "approved"));
  /** Typed names and notes of open change cards; the panel owns them so a minimize keeps them. */
  let cardDrafts = $state<Record<string, { typed: string; note: string; declining: boolean }>>({});
  const unavailableReason = $derived(reasonText($status.data?.engines.find((e) => e.reason)?.reason));
  const latestAnswer = $derived(latestAnswerId(events));
  const canSend = $derived(ready && !busy && !!$session.data && (!active || phase === "waiting_input"));
  const stoppable = $derived(!!active && phase !== "waiting_input");
  const working = $derived(phase === "queued" || phase === "thinking" || phase === "tool");
  const needsYou = $derived(phase === "waiting_confirmation" && !pendingExpired);
  const caption = $derived(
    $session.isPending && dock.open ? "Loading…"
    : $session.error && !$session.data ? "Conversation not loaded"
    : phase === "waiting_confirmation" && pendingExpired ? "The proposal expired"
    : stateCaption(phase, ready),
  );
  /** The live run already shows what it is doing; the bare "Thinking…" line covers a run with no step yet. */
  const liveRun = $derived.by(() => { const last = items.at(-1); return last?.type === "activity" && isLive(last.runId, active); });
  /** The launcher (closed panel) reads the status poll; the open panel reads its session. */
  const launcherPhase = $derived(active ? phase : ($status.data?.active?.phase ?? null));
  const launcherWorking = $derived(launcherPhase === "queued" || launcherPhase === "thinking" || launcherPhase === "tool");
  const launcherNeedsYou = $derived(active ? needsYou : launcherPhase === "waiting_confirmation");
  // A finished request shows a content face for a few seconds; a failed one shows trouble until the next question.
  let doneFlash = $state(false);
  let lastActiveId: string | null = null;
  $effect(() => {
    const id = active?.id ?? null;
    if (lastActiveId && !id) { doneFlash = true; const timer = setTimeout(() => { doneFlash = false; }, 4_000); lastActiveId = id; return () => clearTimeout(timer); }
    lastActiveId = id;
  });
  const troubled = $derived.by(() => { const last = items.at(-1); return last?.type === "notice" && last.tone !== "muted"; });
  /** "done" means one thing: the last request ended with an answer (not a stop, refusal or unknown outcome). */
  const answered = $derived.by(() => { const last = items.at(-1); return last?.type === "message" && last.event.kind === "answer"; });
  const pose = $derived<MascotPose>(
    !ready ? "trouble"
    : launcherWorking ? "thinking"
    : launcherNeedsYou || launcherPhase === "waiting_input" ? "needs-you"
    : troubled ? "trouble"
    : doneFlash && answered ? "done"
    : "idle",
  );

  // Page context: stable route identifiers only, plus the page's own name for the chip.
  const path = $derived(page.url.pathname.replace(base, "") || "/");
  const routeContext = $derived(chattyContext(page.url.pathname));
  const contextDropped = $derived(contextDroppedFor === page.url.pathname);
  const contextLabel = $derived.by(() => {
    if (contextDropped) return null;
    const detail = $pageLabel?.path === page.url.pathname ? $pageLabel.label : undefined;
    const label = getBreadcrumbs(path, detail).at(-1)?.label ?? "";
    if (routeContext.kind === "host") return detail ? `Host ${detail}` : label;
    return label || null;
  });
  const sendContext = () => (contextDropped ? null : chattyContext(page.url.pathname));

  // `@` candidates: loaded the first time the operator types `@`, each list only with its read permission.
  let mentionsWanted = $state(false);
  const mentionSource = (key: string, capability: Capability, load: () => Promise<MentionCandidate[]>) =>
    createQuery(toStore(() => ({ queryKey: ["chatty", "mentions", key], queryFn: load, enabled: mentionsWanted && can && $authStore.can(capability), staleTime: 60_000, retry: false })));
  const mentionHosts = mentionSource("hosts", "hosts.read", async () => (await fetchHosts()).map((h) => ({ kind: "host" as const, id: String(h.id), label: h.fqdn, ...(h.status ? { detail: h.status } : {}) })));
  const mentionAccounts = mentionSource("accounts", "auth.read_metadata", async () => (await accountsApi.list()).accounts.map((a) => ({ kind: "account" as const, id: String(a.id), label: a.label, detail: engineLabel(a.engine) })));
  const mentionProjects = mentionSource("projects", "projects.read", async () => (await fetchProjects()).map((p) => ({ kind: "project" as const, id: p.slug, label: p.slug })));
  const mentionWorkflows = mentionSource("workflows", "workflows.read", async () => (await workflowsApi.list({ status: "active" })).items.map((w) => ({ kind: "workflow" as const, id: w.slug, label: w.slug })));
  const mentionSkills = mentionSource("skills", "content.read", async () => (await fetchSkills()).map((k) => ({ kind: "skill" as const, id: k.slug, label: k.slug })));
  const mentionCandidates = $derived([$mentionHosts, $mentionAccounts, $mentionProjects, $mentionWorkflows, $mentionSkills].flatMap((q) => q.data ?? []));
  const mentionsLoading = $derived([$mentionHosts, $mentionAccounts, $mentionProjects, $mentionWorkflows, $mentionSkills].some((q) => q.isFetching && !q.data));

  // Drafts belong to the conversation (INT-8) and survive a reload.
  const key = $derived(draftKey($authStore.user?.id, $session.data?.generation));
  $effect(() => { const k = key; if (k) untrack(() => { if (!draft) draft = loadDraft(k); }); });
  function draftChanged() { draftRevision++; saveDraft(key, draft); }
  /** A command pill adds to the draft at the caret instead of replacing what was typed. */
  async function insertIntoDraft(text: string) {
    const at = input?.selectionStart ?? draft.length;
    const before = draft.slice(0, at), after = draft.slice(at);
    const lead = before && !/\s$/.test(before) ? " " : "";
    draft = `${before}${lead}${text}${after}`; draftChanged();
    await tick();
    const caret = before.length + lead.length + text.length;
    input?.focus(); input?.setSelectionRange(caret, caret);
  }

  const refresh = () => qc.invalidateQueries({ queryKey: chattyKeys.session });
  const refreshAll = () => { void qc.invalidateQueries({ queryKey: chattyKeys.status }); return refresh(); };
  function followLatest() { followingLatest = true; unreadOutput = false; bottom?.scrollIntoView({ block: "end", behavior: "instant" }); }
  function trackReading() { if (timelineEl) followingLatest = timelineEl.scrollHeight - timelineEl.scrollTop - timelineEl.clientHeight < 64; if (followingLatest) unreadOutput = false; }

  async function openPanel(text?: string) {
    if (!can || !$status.data?.visible) return;
    dock.open = true;
    if (text) { draft = text; draftChanged(); }
    await tick();
    // On a phone the sheet's heading takes focus, so the on-screen keyboard does not cover what the operator opened it to read.
    if (dock.phone) heading?.focus(); else input?.focus();
    // A change waiting for the operator takes focus on its safe choice instead, once the conversation is there.
    focusPendingOnOpen = !text;
  }
  let focusPendingOnOpen = $state(false);
  $effect(() => {
    if (!dock.open || !focusPendingOnOpen || !$session.data) return;
    focusPendingOnOpen = false;
    if (phase === "waiting_confirmation" && pendingCardId) void tick().then(() => requestAnimationFrame(() => void jumpToPending(true)));
  });
  /** Where the operator was reading when the panel closed; reopening returns there (INT-8). */
  let savedScroll: number | null = null;
  function rememberScroll() { savedScroll = timelineEl && !followingLatest ? timelineEl.scrollTop : null; }
  async function closePanel() {
    rememberScroll();
    dock.open = false;
    await tick();
    launcher?.focus();
  }
  function toggle() { if (dock.open) void closePanel(); else void openPanel(); }

  /** Client-side navigation keeps the shell and this conversation; the phone sheet minimizes so the destination is visible. */
  async function navigate(event: MouseEvent, target: string) {
    if (!isPlainClick(event)) return;
    event.preventDefault();
    await goto(`${base}${target}`);
    if (dock.phone) { rememberScroll(); dock.open = false; }
  }
  async function operation(fn: () => Promise<unknown>) {
    busy = true; error = "";
    try { await fn(); await refresh(); } catch (e) { error = e instanceof Error ? e.message : "Chatty could not finish the request."; }
    finally { busy = false; }
  }
  async function local(command: "new" | "clear" | "model" | "wide" | "help", engine?: Engine | null) {
    if (command === "new" || command === "clear") return clear();
    if (command === "model") return select(engine ?? null, null);
    if (command === "wide") return dock.setWide(!dock.wide);
    showHelp = true;
  }
  /** Sends typed text, a suggestion or a slash command. Local commands never reach /messages. */
  async function send(text: string, fromComposer = false) {
    const command = parseSlash(text);
    const clearComposer = () => { if (fromComposer) { draft = ""; draftChanged(); } };
    if (command?.kind === "local") { clearComposer(); return local(command.command, command.engine); }
    if (command?.kind === "error") { error = command.message; return; }
    const message = command?.kind === "prompt" ? command.text : text;
    const submittedRevision = draftRevision;
    if (!message.trim() || !canSend || !$session.data) return;
    const generation = $session.data.generation;
    // Mentions belong to the composer's draft; a starter or suggestion sends none.
    const sent = fromComposer ? mentionPayload(mentions.filter((m) => text.includes(`@${m.label}`))) : [];
    followingLatest = true;
    await operation(async () => {
      if (active && phase === "waiting_input") await api.post(`/admin/chatty/runs/${active.id}/answer`, { text: message, generation });
      else {
        if (!retryMessage || retryMessage.text !== message || retryMessage.generation !== generation) retryMessage = { id: crypto.randomUUID(), text: message, generation, context: sendContext() };
        await api.post("/admin/chatty/messages", { client_message_id: retryMessage.id, generation, text: message, context: retryMessage.context, ...(sent.length ? { mentions: sent } : {}) });
      }
      retryMessage = null;
      if (fromComposer && draftRevision === submittedRevision) { draft = ""; mentions = []; draftChanged(); }
    });
  }
  /** Retry repeats the answered request as a new message (a new client_message_id). */
  async function retry(answerId: number) {
    const text = retryText(events, answerId);
    if (!text) return;
    retryMessage = null;
    await send(text);
  }
  async function stop() {
    if (!active) return;
    await operation(() => api.post(`/admin/chatty/runs/${active.id}/cancel`));
  }
  /** Clears the conversation but keeps the draft; asks once while a request or change is still active. */
  async function clear() {
    if (busy) return;
    if ((active || applying) && !confirmClear) { confirmClear = true; return; }
    confirmClear = false;
    await operation(async () => {
      await api.delete("/admin/chatty/session");
      older = []; olderGeneration = 0; retryMessage = null; decisions = {}; proposals.clear();
      // The draft moves to the new conversation's key.
      void tick().then(() => saveDraft(key, draft));
    });
    await tick();
    input?.focus();
  }
  async function select(engine: Engine | null, model: string | null = null) {
    if (selectionLocked) return;
    await operation(() => api.put("/admin/chatty/selection", { engine, model }));
  }
  async function more() {
    await operation(async () => {
      const data = await fetchChattySession(events[0]?.id);
      olderGeneration = data.generation; older = [...data.events, ...events];
    });
  }
  async function decide(id: string, approve: boolean, confirmText = "", note = "") {
    if (!$session.data) return;
    decisions = { ...decisions, [id]: { busy: true } };
    const body: ChattyDecision = { generation: $session.data.generation, approve };
    if (approve && confirmText) body.confirm_text = confirmText;
    if (!approve && note) body.note = note;
    try {
      await api.post(`/admin/chatty/actions/${id}/decision`, body);
      // Busy until the card shows the new state, so a second confirm cannot land in between.
      await refresh();
      decisions = { ...decisions, [id]: {} };
    } catch (e) {
      const text = e instanceof ApiError && e.code === "chatty_confirm_text"
        ? "The server did not accept the name. Type it exactly as shown; if it still fails, reload this tab and ask Chatty to prepare the change again."
        : e instanceof Error ? e.message : "The decision was not recorded.";
      decisions = { ...decisions, [id]: { error: text } };
    }
  }
  let pendingVisible = $state(false);
  $effect(() => {
    const id = pendingCardId, root = timelineEl;
    void (id && cardDrafts[id.slice("chatty-action-".length)]?.declining); // the note form replaces the buttons
    if (!id || !root || !dock.open) { pendingVisible = false; return; }
    let observer: IntersectionObserver | undefined;
    const frame = requestAnimationFrame(() => {
      const card = document.getElementById(id);
      const target = card?.querySelector(".chatty-card-actions") ?? card;
      if (!target) return;
      observer = new IntersectionObserver(([entry]) => { pendingVisible = !!entry?.isIntersecting; }, { root, threshold: 0.9 });
      observer.observe(target);
    });
    return () => { cancelAnimationFrame(frame); observer?.disconnect(); };
  });
  /** "Needs your OK": bring the pending card into view and focus its safe choice. */
  async function jumpToPending(safe = false) {
    const card = [...items].reverse().find((i) => i.type === "action" && cardStateOf(i.event, i.results, active) === "pending");
    if (!card || card.type !== "action") return;
    const element = document.getElementById(`chatty-action-${card.event.body.id}`);
    element?.scrollIntoView({ block: "center", behavior: "instant" });
    const danger = previewOf(card.event).risk === "danger";
    (element?.querySelector(danger || safe ? ".chatty-not-now" : ".chatty-confirm") as HTMLElement | null ?? element)?.focus();
  }
  function panelKeys(event: KeyboardEvent) {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault(); event.stopPropagation();
    // The innermost layer first: the command list, the pending clear question, then the panel.
    if (showHelp) { showHelp = false; input?.focus(); return; }
    if (confirmClear) { confirmClear = false; return; }
    void closePanel();
  }

  /** Page questions when the starters endpoint does not answer; the server's list is the same. */
  const starters = $derived.by(() => {
    const kind = routeContext.kind, at = routeContext.page;
    if (kind === "host") return ["Explain this host's current state", "Which engines can this host use?"];
    if (kind === "project") return ["Summarize this project's board", "What changed in this project recently?"];
    if (kind === "skill") return ["Explain what this skill does"];
    if (at === "hosts") return ["Which hosts are offline, and why?", "Which hosts need attention?"];
    if (at === "accounts") return ["How much quota is left on each engine?", "Which accounts need a new login?"];
    if (at === "settings") return ["What do Chatty's settings control?"];
    return ["What needs my attention right now?", "How much quota is left on each engine?"];
  });

  let seenCount = 0;
  $effect(() => {
    const count = $session.data?.events.length;
    if (dock.open && count) {
      const grew = count > seenCount;
      seenCount = count;
      if (untrack(() => followingLatest)) void tick().then(followLatest);
      else if (grew) unreadOutput = true;
    }
  });
  $effect(() => {
    const el = timelineEl;
    if (!dock.open || !el || savedScroll === null || !$session.data) return;
    const top = savedScroll;
    savedScroll = null;
    void tick().then(() => { el.scrollTop = top; });
  });
  $effect(() => {
    if (!dock.open) return;
    clock = Date.now();
    const timer = setInterval(() => { clock = Date.now(); }, 15_000);
    return () => clearInterval(timer);
  });
  $effect(() => {
    if (!(dock.open || watching) || !can) return;
    const stream = new EventSource("/admin/chatty/events");
    stream.addEventListener("changed", () => { void refreshAll(); tabs?.postMessage({ user: $authStore.user?.id }); });
    stream.onopen = () => { void refreshAll(); };
    return () => stream.close();
  });
  /** Tells this operator's other tabs that the conversation changed; they re-read the status (never content). */
  let tabs: BroadcastChannel | null = null;
  onMount(() => {
    tabs = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("codex-chatty");
    if (tabs) tabs.onmessage = (event: MessageEvent<{ user?: number }>) => { if (event.data?.user === $authStore.user?.id) void refreshAll(); };
    return () => { tabs?.close(); tabs = null; };
  });
  onMount(() => {
    const show = (event: Event) => { const text = (event as CustomEvent<{ text?: string } | undefined>).detail?.text; void openPanel(text); };
    const flip = () => { if ($status.data?.visible) toggle(); };
    window.addEventListener("codex:open-chatty", show);
    window.addEventListener("codex:toggle-chatty", flip);
    return () => { window.removeEventListener("codex:open-chatty", show); window.removeEventListener("codex:toggle-chatty", flip); };
  });
</script>

{#if can && $status.data?.visible}
  {#if !dock.open}
    <button bind:this={launcher} type="button" class="chatty-launcher" aria-label={`Open Chatty${!ready ? ", no AI access available" : launcherNeedsYou ? ", a change needs your OK" : launcherPhase === "waiting_input" ? ", Chatty asked you something" : launcherWorking ? ", working" : ""}`}
      title={!ready ? "Chatty · no AI access available" : launcherNeedsYou ? "Chatty · a change needs your OK (C)" : launcherPhase === "waiting_input" ? "Chatty · asked you something (C)" : launcherWorking ? "Chatty · working (C)" : "Chatty (C)"} onclick={() => void openPanel()}>
      <ChattyMascot size={42} {pose} />
      {#if !ready}<span class="offline" aria-hidden="true"></span>{:else if launcherNeedsYou || launcherPhase === "waiting_input"}<span class="needs-you" aria-hidden="true">!</span>{:else if launcherWorking}<span class="working" aria-hidden="true"></span>{/if}
    </button>
  {:else}
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <!-- A complementary landmark beside the page; on phones a modal dialog (an aside may not take role="dialog"). -->
    <svelte:element this={dock.phone ? "div" : "aside"} class="chatty-dock" class:wide={dock.wide} role={dock.phone ? "dialog" : undefined} aria-modal={dock.phone ? "true" : undefined} aria-label="Chatty" onkeydown={panelKeys}>
      <header class="flex h-12 shrink-0 items-center gap-2 border-b px-3">
        <ChattyMascot size={28} {pose} />
        <div class="min-w-0 flex-1">
          <h2 bind:this={heading} tabindex="-1" class="rounded-sm text-body font-semibold leading-tight focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">Chatty</h2>
          <p class="truncate text-caption leading-tight {phase === 'waiting_confirmation' && !pendingExpired ? 'text-primary' : 'text-muted-foreground'}" aria-live="polite">{caption}</p>
        </div>
        {#if !dock.phone}
          <button type="button" class="chatty-icon-button" aria-label={dock.wide ? "Narrow Chatty" : "Widen Chatty"} title={dock.wide ? "Narrow" : "Widen"} onclick={() => dock.setWide(!dock.wide)}>
            {#if dock.wide}<Minimize2 size={16} />{:else}<Maximize2 size={16} />{/if}
          </button>
        {/if}
        <DropdownMenu.Root>
          <DropdownMenu.Trigger class="chatty-icon-button" aria-label="More Chatty actions" title="More"><Ellipsis size={16} /></DropdownMenu.Trigger>
          <DropdownMenu.Content align="end" class="w-60">
            <DropdownMenu.Item disabled={busy} onSelect={() => void clear()}><Trash2 size={16} aria-hidden="true" />Clear conversation</DropdownMenu.Item>
            <DropdownMenu.Item onSelect={() => { showHelp = true; }}><CircleHelp size={16} aria-hidden="true" />Commands</DropdownMenu.Item>
            {#if $authStore.can("chatty.manage")}
              <DropdownMenu.Separator />
              <DropdownMenu.Item onSelect={() => void goto(`${base}/settings#chatty`).then(() => { if (dock.phone) dock.open = false; })}><Settings size={16} aria-hidden="true" />Chatty settings</DropdownMenu.Item>
            {/if}
          </DropdownMenu.Content>
        </DropdownMenu.Root>
        <button type="button" class="chatty-icon-button" aria-label="Minimize Chatty" title="Minimize (Esc)" onclick={() => void closePanel()}><Minus size={16} /></button>
      </header>

      <div bind:this={timelineEl} onscroll={trackReading} class="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3" role="log" aria-label="Chatty conversation">
        {#if $session.data?.has_older}<button type="button" class="mt-3 text-body-sm text-primary underline-offset-4 hover:underline" onclick={() => void more()} disabled={busy}>Load older messages</button>{/if}
        {#if $session.isPending}
          <p class="flex items-center justify-center gap-2 py-12 text-body-sm text-muted-foreground" role="status"><ChattyMascot size={20} thinking />Loading the conversation…</p>
        {:else if $session.error && !$session.data}
          <div class="mx-auto flex max-w-sm flex-col items-center gap-3 py-12 text-center text-body-sm" role="alert">
            <p>I couldn't load our conversation: {$session.error.message}</p>
            <Button variant="outline" size="sm" onclick={() => void $session.refetch()}><RotateCcw size={14} aria-hidden="true" />Try again</Button>
          </div>
        {:else if events.length === 0}
          <ChattyStarters context={routeContext} {canSend} offline={!ready} fallback={starters} offlineReason={unavailableReason}
            settingsHref={$authStore.can("chatty.manage") ? `${base}/settings#chatty` : null} onSettings={(e) => void navigate(e, "/settings#chatty")} onSend={(text) => void send(text)}
            onCommand={(text) => void insertIntoDraft(text)} onHelp={() => { showHelp = true; }} {pose} />
        {/if}
        {#each chatTurns as turn (turn.key)}
          {#if turn.type === "user"}
            <ChattyMessage event={turn.item.event} latest={false} asking={false} {canSend} {clock} retryable={false} {proposals}
              onSend={(text) => void send(text)} onRetry={() => {}} onOther={() => input?.focus()} onNavigate={(e, target) => void navigate(e, target)} />
          {:else}
            {@const info = turnMeta(turn, events)}
            {@const changed = turn.items.some((i) => i.type === "action" && ["applied", "unknown"].includes(cardStateOf(i.event, i.results, active)))}
            <MessageFrame id={`chatty-${turn.key}`} name="Chatty" createdAt={info.createdAt} class="my-3 max-w-none">
              {#snippet lead()}<ChattyMascot size={20} />{/snippet}
              {#snippet meta()}{#if info.engine && isEngine(info.engine)}<span class="ml-2 text-caption font-normal text-muted-foreground" title={info.fallback ? "The engine you chose was unavailable, so another one answered." : undefined}>{engineLabel(info.engine)}{info.fallback ? " · fallback" : ""}</span>{/if}{/snippet}
              {#each turn.items as item (item.key)}
              {#if item.type === "message"}
                {@const event = item.event}
                <ChattyMessage {event} latest={event.id === latestAnswer} asking={event.kind === "question" && active?.id === event.runId && phase === "waiting_input"}
                  {canSend} {clock} {proposals} retryable={!changed && !!retryText(events, event.id)} onSend={(text) => void send(text)} onRetry={() => void retry(event.id)}
                  onOther={() => input?.focus()} onNavigate={(e, target) => void navigate(e, target)} />
              {:else if item.type === "activity"}
                <ActivityRun steps={item.steps} live={item === items.at(-1) && isLive(item.runId, active)} {phase} />
              {:else if item.type === "action"}
                {@const body = item.event.body}
                {@const cardState = cardStateOf(item.event, item.results, active)}
                {@const receipt = item.results.at(-1)?.body}
                <ChangeCard domId={`chatty-action-${body.id}`} bind:draftInputs={cardDrafts[body.id ?? ""]} preview={previewOf(item.event)} {cardState} expiresAt={body.expires_at ?? null} now={clock}
                  busy={!!decisions[body.id ?? ""]?.busy} error={decisions[body.id ?? ""]?.error ?? null}
                  summary={receipt?.summary ?? (receipt?.text ? [receipt.text] : [])} note={receipt?.note ?? null} receiptAt={item.results.at(-1)?.createdAt ?? null}
                  footnote="Runs with your permissions. Chatty records a receipt."
                  technical={{ request: body.arguments ?? null, changed_fields: body.before ?? null }}
                  onConfirm={(text) => void decide(body.id!, true, text)} onReject={(note) => void decide(body.id!, false, "", note)}
                  onNavigate={(e, target) => void navigate(e, target)} />
              {:else if item.type === "result"}
                {@const body = item.event.body}
                <p class="my-2 flex items-start gap-2 text-body-sm {body.status === 'succeeded' ? 'text-success' : body.status === 'rejected' ? 'text-muted-foreground' : 'text-warning'}">
                  {#if body.status === "succeeded"}<Check size={16} class="mt-0.5 shrink-0" aria-hidden="true" />{:else if body.status === "rejected"}<Undo2 size={16} class="mt-0.5 shrink-0" aria-hidden="true" />{:else}<CircleAlert size={16} class="mt-0.5 shrink-0" aria-hidden="true" />{/if}
                  <span class="min-w-0 break-words">{(body.summary ?? []).join(" ") || (body.status === "succeeded" ? "A change was applied." : body.status === "rejected" ? "A change was not carried out." : body.text || "A change did not complete.")}</span>
                </p>
              {:else}
                <p class="my-2 flex items-start gap-2 text-body-sm {item.tone === 'destructive' ? 'text-destructive' : item.tone === 'warning' ? 'text-warning' : 'text-muted-foreground'}">
                  {#if item.tone === "muted"}<Square size={16} class="mt-0.5 shrink-0" aria-hidden="true" />{:else}<CircleAlert size={16} class="mt-0.5 shrink-0" aria-hidden="true" />{/if}
                  <span class="min-w-0 break-words">{item.text}</span>
                </p>
                {#if item.tone !== "muted" && !changed && turn === chatTurns.at(-1) && retryText(events, item.event.id)}
                  <Button variant="outline" size="sm" class="chatty-element mb-2" disabled={!canSend} onclick={() => void retry(item.event.id)}><RotateCcw size={14} aria-hidden="true" />Try again</Button>
                {/if}
              {/if}
              {/each}
            </MessageFrame>
          {/if}
        {/each}
        {#if working && !liveRun && !applying}
          <p class="my-2 flex items-center gap-2 text-body-sm text-muted-foreground">
            <span class="chatty-pulse h-2 w-2 shrink-0 rounded-full bg-primary" aria-hidden="true"></span>
            {phase === "queued" ? "Waiting for a free slot…" : phase === "tool" ? "Working…" : "Thinking…"}
          </p>
        {/if}
        <div bind:this={bottom} class="h-2"></div>
      </div>

      <div class="shrink-0 space-y-2 px-3 empty:hidden">
        {#if unreadOutput}<button type="button" class="chatty-strip" onclick={followLatest}><ArrowDown size={16} aria-hidden="true" />Show new messages</button>{/if}
        {#if pendingCardId && phase === "waiting_confirmation" && !pendingVisible}<button type="button" class="chatty-strip text-primary" onclick={() => void jumpToPending(true)}>Needs your OK: review the change</button>{/if}
        {#if !ready && (events.length > 0 || !$session.data)}
          <p class="pt-2 text-body-sm text-muted-foreground">Chatty can't reach an AI right now{unavailableReason ? `: ${unavailableReason}` : ""}.{draft.trim() ? " Your draft stays here." : ""}{#if $authStore.can("chatty.manage")}{" "}<a class="text-primary underline-offset-4 hover:underline" href={`${base}/settings#chatty`} onclick={(e) => void navigate(e, "/settings#chatty")}>Chatty settings</a>{/if}</p>
        {/if}
        {#if confirmClear}
          <div class="chatty-confirm-clear pt-2 text-body-sm" role="alert">
            <p>{applying ? "A change is being applied right now." : "Chatty is still working on a request."} Clear the conversation anyway? Your draft stays.</p>
            <div class="mt-2 flex flex-wrap gap-2">
              <Button variant="outline" size="sm" class="chatty-element" disabled={busy} onclick={() => void clear()}>Clear anyway</Button>
              <Button variant="ghost" size="sm" class="chatty-element" onclick={() => { confirmClear = false; input?.focus(); }}>Keep it</Button>
            </div>
          </div>
        {/if}
        {#if error || ($session.error && $session.data)}<p class="pt-2 text-body-sm text-destructive" role="alert">{error || $session.error?.message}</p>{/if}
      </div>
      <ChattyComposer bind:draft bind:input bind:mentions {mentionCandidates} {mentionsLoading} {contextLabel} {canSend} {stoppable} {busy} answering={phase === "waiting_input"}
        offline={!ready} notLoaded={!$session.data} waiting={phase === "waiting_confirmation"} {applying} expiredProposal={pendingExpired}
        engines={$status.data.engines} selection={$session.data?.selection} {selectionLocked} {showHelp}
        onDraft={draftChanged} onSubmit={(text) => void send(text, true)} onStop={() => void stop()} onMentionsWanted={() => { mentionsWanted = true; }}
        onDropContext={() => { contextDroppedFor = page.url.pathname; }} onSelect={(engine, model) => void select(engine, model)} onCloseHelp={() => { showHelp = false; }} />
    </svelte:element>
  {/if}
{/if}

<style>
  :global(.chatty-suggestion) { display: inline-flex; max-width: 100%; align-items: center; gap: .5rem; min-height: 2rem; border: 1px solid hsl(var(--border)); border-radius: var(--radius-sm); background: hsl(var(--background)); padding: .25rem .75rem; text-align: left; font-size: .875rem; line-height: 1.25rem; transition: background-color var(--dur, .12s); }
  :global(.chatty-suggestion:hover:not(:disabled)) { background: hsl(var(--accent)); color: hsl(var(--accent-foreground)); }
  /* Disabled without opacity (ACC-2): readable, quiet surface, not-allowed cursor. */
  :global(.chatty-suggestion:disabled) { cursor: not-allowed; background: hsl(var(--muted)); color: hsl(var(--muted-foreground)); }
  :global(.chatty-suggestion:focus-visible), .chatty-strip:focus-visible { outline: 2px solid hsl(var(--ring)); outline-offset: 2px; }
  :global(.chatty-action-danger) { border: 1px solid hsl(var(--destructive)); color: hsl(var(--destructive)); }
  :global(.chatty-details summary), :global(.chatty-source summary) { list-style: none; }
  :global(.chatty-details summary::-webkit-details-marker), :global(.chatty-source summary::-webkit-details-marker) { display: none; }
  :global(.chatty-details[open] > summary .chatty-disclosure), :global(.chatty-source[open] > summary .chatty-disclosure) { transform: rotate(90deg); }
  :global(.chatty-details summary:focus-visible) { outline: 2px solid hsl(var(--ring)); outline-offset: 2px; }
  @media (any-pointer: coarse) { :global(.chatty-element) { min-height: 44px; } :global(.chatty-icon-button) { min-width: 44px; min-height: 44px; } }
  .chatty-strip { display: flex; width: 100%; min-height: 2.25rem; align-items: center; justify-content: center; gap: .5rem; margin-top: .5rem; border: 1px solid hsl(var(--border)); border-radius: var(--radius-sm); background: hsl(var(--card)); font-size: .875rem; font-weight: 500; }
  .chatty-strip:hover { background: hsl(var(--accent)); }
  .chatty-pulse { animation: chatty-pulse 1.2s ease-in-out infinite; }
  @keyframes chatty-pulse { 50% { opacity: .3; } }

  .chatty-launcher { position: fixed; right: 1.25rem; bottom: 1.25rem; z-index: 40; display: grid; place-items: center; width: 52px; height: 52px; border-radius: var(--radius); background: hsl(var(--background)); border: 1px solid hsl(var(--border)); box-shadow: var(--shadow-pop); }
  .chatty-launcher:focus-visible, :global(.chatty-icon-button:focus-visible) { outline: 2px solid hsl(var(--ring)); outline-offset: 3px; }
  :global(.chatty-icon-button) { display: inline-flex; align-items: center; justify-content: center; min-width: 36px; min-height: 36px; border-radius: var(--radius-sm); color: hsl(var(--muted-foreground)); }
  :global(.chatty-icon-button:hover) { background: hsl(var(--accent)); color: hsl(var(--foreground)); }
  .offline, .needs-you, .working { position: absolute; right: 3px; top: 3px; box-shadow: 0 0 0 2px hsl(var(--background)); }
  /* Two shapes, not two colours (VIS-4): a hollow ring for offline, a filled badge with "!" for "needs you". */
  .offline { width: 16px; height: 16px; border-radius: 100%; border: 2px solid hsl(var(--muted-foreground)); background: hsl(var(--background)); }
  /* A slash through the ring: "off" reads without colour (VIS-4). */
  .offline::after { content: ""; position: absolute; left: 50%; top: -1px; bottom: -1px; width: 2px; background: hsl(var(--muted-foreground)); transform: translateX(-50%) rotate(45deg); }
  /* Working: a small filled dot, the same shape family as the panel's pulse. */
  .working { width: 12px; height: 12px; border-radius: 100%; background: hsl(var(--primary)); }
  .needs-you { display: grid; place-items: center; min-width: 18px; height: 18px; right: -5px; top: -5px; border-radius: 100%; background: hsl(var(--primary)); color: hsl(var(--primary-foreground)); font-size: 12px; font-weight: 700; line-height: 1; }

  /* Overlay (768-1439 px, and wide below 1680 px): floating, non-modal, below the top bar. */
  .chatty-dock { position: fixed; z-index: 45; top: 3.5rem; right: .75rem; bottom: .75rem; width: min(400px, calc(100vw - 1.5rem)); display: flex; flex-direction: column; overflow: hidden; border: 1px solid hsl(var(--border)); border-radius: var(--radius); background: hsl(var(--background)); color: hsl(var(--foreground)); box-shadow: var(--shadow-pop); animation: chatty-open 160ms ease-out; }
  .chatty-dock.wide { width: min(560px, calc(100vw - 1.5rem)); }
  @keyframes chatty-open { from { opacity: 0; transform: translateX(.5rem); } }
  /* Docked (>= 1440 px; wide from 1680 px): a column that pushes main and keeps >= 784 px for it. */
  @media (min-width: 1440px) {
    .chatty-dock:not(.wide) { position: relative; inset: auto; z-index: auto; flex-shrink: 0; height: 100%; width: 400px; border-width: 0 0 0 1px; border-radius: 0; box-shadow: none; }
  }
  @media (min-width: 1680px) {
    .chatty-dock.wide { position: relative; inset: auto; z-index: auto; flex-shrink: 0; height: 100%; width: 560px; border-width: 0 0 0 1px; border-radius: 0; box-shadow: none; }
  }
  /* Short viewports (landscape phones, zoomed windows): the whole column scrolls instead of squeezing the conversation to nothing. */
  @media (max-height: 420px) {
    .chatty-dock { overflow-y: auto; }
    .chatty-dock > [role="log"] { flex: none; min-height: 14rem; }
  }
  /* Phone (< 768 px): full-screen modal sheet above the tab bar; the shell behind it is inert. */
  @media (max-width: 767px) {
    .chatty-launcher { bottom: calc(.375rem + env(safe-area-inset-bottom)); right: .5rem; z-index: 41; }
    .chatty-dock, .chatty-dock.wide { inset: 0; z-index: 60; width: auto; border: 0; border-radius: 0; box-shadow: none; padding-bottom: env(safe-area-inset-bottom); }
  }
  @media (prefers-reduced-motion: reduce) { .chatty-dock { animation: none; } .chatty-pulse { animation: none; } }
</style>
