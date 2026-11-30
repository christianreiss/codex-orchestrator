<script lang="ts">
  /**
   * Chatty: the single state owner (queries, SSE stream, draft, reading
   * position) for one panel that CSS docks (>= 1440 px), floats (768-1439 px)
   * or turns into a full-screen phone sheet. The panel is non-modal except on
   * phones, so the page stays usable while Chatty helps with it. On the Chatty
   * page (/assistant) the same mounted panel moves into the page's conversation
   * column (dock.slot), so there is never a second conversation or stream.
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
  import { chattyKeys, fetchChattyStatus, fetchChattySession, chattyContext, deleteChattyConversation, startChattyConversation, type ChattyDecision, type ChattyEvent, type Engine } from "$lib/api/chatty";
  import * as DropdownMenu from "$lib/components/ui/dropdown-menu";
  import { conversationFrames, focusFirstNew, isPlainClick } from "./elements";
  import { chattyDock as dock, draftKey, loadDraft, saveDraft } from "./dock.svelte";
  import { cardStateOf, isLive, phaseOf, previewOf, reasonText, retryText, stateCaption, requestState, timeline, DELETE_KEPT, DRAFT_STAYS } from "./presentation";
  import { Button } from "$lib/components/ui/button";
  import RotateCcw from "@lucide/svelte/icons/rotate-ccw";
  import { engineLabel } from "$lib/constants/engines";
  import { parseSlash } from "./slash";
  import { mentionPayload, type MentionCandidate } from "./mentions";
  import { ProposalCards } from "./proposals.svelte";
  import { fetchProjects, fetchSkills } from "$lib/api/quicksearch";
  import { hostStatusLabel } from "$lib/api/hosts";
  import type { HostsListResponse } from "$lib/api/types";
  import { accountsApi } from "$lib/api/accounts";
  import { workflowsApi } from "$lib/api/workflows";
  import ChattyMascot, { type MascotPose } from "./ChattyMascot.svelte";
  import ChattyStarters from "./ChattyStarters.svelte";
  import ChattyTimeline from "./ChattyTimeline.svelte";
  import ChattyComposer from "./ChattyComposer.svelte";
  import AppWindow from "@lucide/svelte/icons/app-window";
  import ArrowDown from "@lucide/svelte/icons/arrow-down";
  import CircleHelp from "@lucide/svelte/icons/circle-help";
  import Ellipsis from "@lucide/svelte/icons/ellipsis";
  import Maximize2 from "@lucide/svelte/icons/maximize-2";
  import Minimize2 from "@lucide/svelte/icons/minimize-2";
  import Minus from "@lucide/svelte/icons/minus";
  import Settings from "@lucide/svelte/icons/settings";
  import SquarePen from "@lucide/svelte/icons/square-pen";
  import Trash2 from "@lucide/svelte/icons/trash-2";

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
  /** New chat asks once while a request (or a change) is still running; deleting the conversation always asks once. */
  let confirmReset = $state<"new" | "clear" | null>(null);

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
    // A new request ends the previous flash (its timer was cleared with this re-run).
    if (id) doneFlash = false;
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
  // The Chatty page itself is no context worth sending.
  const onChattyPage = $derived(path === "/assistant");
  /** The Chatty page shows an archived conversation (`?c=<generation>`); the current one has its own slot. */
  const archivedOnPage = $derived(onChattyPage && /^\d+$/.test(page.url.searchParams.get("c") ?? ""));
  const contextDropped = $derived(onChattyPage || contextDroppedFor === page.url.pathname);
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
  // Host state in the hosts table's own words ("Online", "Offline"), never the raw status field.
  const mentionHosts = mentionSource("hosts", "hosts.read", async () => ((await api.get<HostsListResponse>("/admin/hosts")).hosts ?? []).map((h) => ({ kind: "host" as const, id: String(h.id), label: h.fqdn, detail: hostStatusLabel(h) })));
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
  const refreshAll = () => { void qc.invalidateQueries({ queryKey: chattyKeys.status }); void qc.invalidateQueries({ queryKey: chattyKeys.conversations }); return refresh(); };
  /** After a starter or a reset the composer leads; on a phone sheet its heading does, so the keyboard does not cover the answer. */
  function focusComposer() { if (dock.phone && !dock.slot) heading?.focus(); else input?.focus(); }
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
    // On the Chatty page the conversation is the page; it is not minimized.
    if (dock.slot) return;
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
    if (dock.phone && !dock.slot) { rememberScroll(); dock.open = false; }
  }
  async function operation(fn: () => Promise<unknown>) {
    busy = true; error = "";
    try { await fn(); await refresh(); } catch (e) { error = e instanceof Error ? e.message : "Chatty could not finish the request."; }
    finally { busy = false; }
  }
  async function local(command: "new" | "clear" | "model" | "wide" | "help", engine?: Engine | null) {
    if (command === "new" || command === "clear") return reset(command);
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
  /**
   * "new" archives the conversation into the history (read-only from then on); "clear" deletes it.
   * Both keep the unsent draft and move it to the new conversation. New chat asks once while a
   * request or change is still running; deleting always asks once, since it cannot be undone.
   */
  /** A reset asked for before the conversation loaded (New chat on a cold Chatty page) runs once it has. */
  let pendingReset = $state<"new" | "clear" | null>(null);
  $effect(() => {
    if (!pendingReset || !$session.data || busy) return;
    const kind = pendingReset;
    pendingReset = null;
    void untrack(() => reset(kind));
  });
  async function reset(kind: "new" | "clear") {
    if (!$session.data) { pendingReset = kind; return; }
    if (busy) return;
    // An empty conversation has nothing to keep or delete.
    if (!events.length && !active) { confirmReset = null; focusComposer(); return; }
    if (confirmReset !== kind && (kind === "clear" || active || applying)) { confirmReset = kind; return; }
    confirmReset = null;
    const generation = $session.data.generation, oldKey = key;
    await operation(async () => {
      if (kind === "new") await startChattyConversation(); else await deleteChattyConversation(generation);
      older = []; olderGeneration = 0; retryMessage = null; decisions = {}; cardDrafts = {}; proposals.clear();
      void qc.invalidateQueries({ queryKey: chattyKeys.conversations });
    });
    // The session was re-read: the draft moves to the new conversation's key.
    await tick();
    if (key !== oldKey) { saveDraft(oldKey, ""); saveDraft(key, draft); }
    focusComposer();
  }
  /** The confirmation takes focus on its safe choice; Escape or "Keep it" hands it back to the composer. */
  function cancelReset() { confirmReset = null; input?.focus(); }
  $effect(() => { if (confirmReset) void tick().then(() => panelEl?.querySelector<HTMLElement>(".chatty-confirm-clear .chatty-keep")?.focus()); });
  async function select(engine: Engine | null, model: string | null = null) {
    if (selectionLocked) return;
    await operation(() => api.put("/admin/chatty/selection", { engine, model }));
  }
  /** Same control, wording and failure line as the archived conversation's "Load older messages". */
  let loadingOlder = $state(false), olderError = $state<string | null>(null), olderHasMore = $state(false);
  async function more() {
    loadingOlder = true; olderError = null;
    const before = conversationFrames(timelineEl);
    try {
      const data = await fetchChattySession(events[0]?.id);
      olderGeneration = data.generation; older = [...data.events, ...events]; olderHasMore = !!data.has_older;
      await tick(); focusFirstNew(timelineEl, before);
    } catch (e) { olderError = e instanceof Error ? e.message : "Chatty couldn't load older messages."; }
    finally { loadingOlder = false; }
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
    if (confirmReset) { confirmReset = null; return; }
    void closePanel();
  }

  /** A `/status` pill runs the command when something is already typed (the draft stays); into an empty draft it is inserted. */
  function starterCommand(text: string) {
    if (text !== "@" && draft.trim()) return void send(text);
    void insertIntoDraft(text);
  }

  // The Chatty page lends the panel its conversation column: the panel opens there and moves into it.
  let panelEl = $state<HTMLElement>();
  let openBeforePage: boolean | null = null;
  $effect(() => {
    const slot = dock.slot, onPage = onChattyPage, archivedShown = archivedOnPage;
    untrack(() => {
      if (slot) { if (openBeforePage === null) openBeforePage = dock.open; dock.open = true; }
      // An archived conversation on the page: the panel stays out of the way until the operator leaves the page.
      else if (archivedShown) { if (openBeforePage === null) openBeforePage = dock.open; dock.open = false; }
      // Still on the page (its list is loading, the slot comes next): leave the panel and its stream as they are.
      else if (onPage) { /* unchanged */ }
      else if (openBeforePage !== null) { dock.open = openBeforePage && !dock.phone; openBeforePage = null; }
    });
  });
  $effect(() => {
    const el = panelEl, slot = dock.slot;
    if (!el || !slot) return;
    const home = el.parentNode, anchor = el.nextSibling;
    slot.appendChild(el);
    // Back home before its own anchor, so Svelte finds the panel where it left it. A panel Svelte
    // removed itself (a remount) is not brought back.
    return () => { if (el.parentNode === slot && home) home.insertBefore(el, anchor && anchor.parentNode === home ? anchor : null); };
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
    const flip = () => {
      if (!$status.data?.visible || dock.slot) return;
      // On the Chatty page the current conversation lives in the page, not in a panel over it.
      if (onChattyPage) void goto(`${base}/assistant?c=current`); else toggle();
    };
    // The Chatty page's "New chat" goes through the panel, which asks once while a request still runs.
    const resetFrom = (event: Event) => { const kind = (event as CustomEvent<"new" | "clear">).detail; if (kind === "new" || kind === "clear") void tick().then(() => reset(kind)); };
    window.addEventListener("codex:open-chatty", show);
    window.addEventListener("codex:toggle-chatty", flip);
    window.addEventListener("codex:chatty-reset", resetFrom);
    return () => { window.removeEventListener("codex:open-chatty", show); window.removeEventListener("codex:toggle-chatty", flip); window.removeEventListener("codex:chatty-reset", resetFrom); };
  });
</script>

{#if can && $status.data?.visible}
  <!-- The Chatty page lists the current conversation itself; a launcher there would open it a second time. -->
  {#if !dock.open}
    {#if !onChattyPage}
    <button bind:this={launcher} type="button" class="chatty-launcher" aria-label={`Open Chatty${!ready ? ", no AI access available" : launcherNeedsYou ? ", a change needs your OK" : launcherPhase === "waiting_input" ? ", Chatty asked you something" : launcherWorking ? ", working" : ""}`}
      title={!ready ? "Chatty · no AI access available" : launcherNeedsYou ? "Chatty · a change needs your OK (C)" : launcherPhase === "waiting_input" ? "Chatty · asked you something (C)" : launcherWorking ? "Chatty · working (C)" : "Chatty (C)"} onclick={() => void openPanel()}>
      <ChattyMascot size={42} {pose} />
      {#if !ready}<span class="offline" aria-hidden="true"></span>{:else if launcherNeedsYou || launcherPhase === "waiting_input"}<span class="needs-you" aria-hidden="true">!</span>{:else if launcherWorking}<span class="working" aria-hidden="true"></span>{/if}
    </button>
    {/if}
  {:else}
    {@const sheet = dock.phone && !dock.slot}
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <!-- A complementary landmark beside the page; on phones a modal dialog (an aside may not take role="dialog"). -->
    <svelte:element this={sheet ? "div" : "aside"} bind:this={panelEl} class="chatty-dock" class:wide={dock.wide} class:in-page={!!dock.slot} role={sheet ? "dialog" : undefined} aria-modal={sheet ? "true" : undefined} aria-label="Chatty" onkeydown={panelKeys}>
      <header class="flex h-12 shrink-0 items-center gap-2 border-b px-3">
        <ChattyMascot size={28} {pose} />
        <div class="min-w-0 flex-1">
          <h2 bind:this={heading} tabindex="-1" class="rounded-sm text-body font-semibold leading-tight focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{dock.slot ? "Current conversation" : "Chatty"}</h2>
          <p class="truncate text-caption leading-tight {requestState(active, pendingExpired)?.tone === 'attention' ? 'text-primary' : 'text-muted-foreground'}" aria-live="polite">{caption}</p>
        </div>
        {#if !dock.phone && !dock.slot}
          <button type="button" class="chatty-icon-button" aria-label={dock.wide ? "Narrow Chatty" : "Widen Chatty"} title={dock.wide ? "Narrow" : "Widen"} onclick={() => dock.setWide(!dock.wide)}>
            {#if dock.wide}<Minimize2 size={16} />{:else}<Maximize2 size={16} />{/if}
          </button>
        {/if}
        <DropdownMenu.Root>
          <DropdownMenu.Trigger class="chatty-icon-button" aria-label="More Chatty actions" title="More"><Ellipsis size={16} /></DropdownMenu.Trigger>
          <DropdownMenu.Content align="end" class="w-64">
            <DropdownMenu.Item disabled={busy || !$session.data} onSelect={() => void reset("new")}><SquarePen size={16} aria-hidden="true" />New chat</DropdownMenu.Item>
            {#if !dock.slot}
              <DropdownMenu.Item onSelect={() => void goto(`${base}/assistant`)}><AppWindow size={16} aria-hidden="true" />Open full page</DropdownMenu.Item>
            {/if}
            <DropdownMenu.Item onSelect={() => { showHelp = true; }}><CircleHelp size={16} aria-hidden="true" />Commands</DropdownMenu.Item>
            {#if $authStore.can("chatty.manage")}
              <DropdownMenu.Item onSelect={() => void goto(`${base}/settings#chatty`).then(() => { if (dock.phone && !dock.slot) dock.open = false; })}><Settings size={16} aria-hidden="true" />Chatty settings</DropdownMenu.Item>
            {/if}
            <DropdownMenu.Separator />
            <DropdownMenu.Item disabled={busy || !$session.data} onSelect={() => void reset("clear")}><Trash2 size={16} aria-hidden="true" />Delete conversation…</DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Root>
        {#if !dock.slot}
          <button type="button" class="chatty-icon-button" aria-label="Minimize Chatty" title="Minimize (Esc)" onclick={() => void closePanel()}><Minus size={16} /></button>
        {/if}
      </header>

      <div bind:this={timelineEl} onscroll={trackReading} class="chatty-log min-h-0 flex-1 overflow-y-auto overscroll-contain px-3" role="log" aria-label="Chatty conversation">
        {#if $session.data && ($session.data.generation === olderGeneration ? olderHasMore : $session.data.has_older)}
          <Button variant="outline" class="chatty-element chatty-older mt-3" aria-disabled={busy || loadingOlder} aria-busy={loadingOlder} onclick={() => { if (!(busy || loadingOlder)) void more(); }}>{loadingOlder ? "Loading older messages…" : "Load older messages"}</Button>
          <p class="mt-1 text-body-sm text-destructive empty:hidden" role="status">{olderError ? "Older messages did not load. Try again." : ""}</p>
        {/if}
        {#if $session.isPending}
          <p class="flex items-center justify-center gap-2 py-12 text-body-sm text-muted-foreground" role="status"><ChattyMascot size={20} thinking />Loading the conversation…</p>
        {:else if $session.error && !$session.data}
          <div class="mx-auto flex max-w-sm flex-col items-center gap-3 py-12 text-center text-body-sm" role="alert">
            <p>I couldn't load our conversation: {$session.error.message}</p>
            <Button variant="outline" size="sm" onclick={() => void $session.refetch()}><RotateCcw size={14} aria-hidden="true" />Try again</Button>
          </div>
        {:else if events.length === 0}
          <ChattyStarters context={routeContext} {canSend} offline={!ready} offlineReason={unavailableReason}
            settingsHref={$authStore.can("chatty.manage") ? `${base}/settings#chatty` : null} onSettings={(e) => void navigate(e, "/settings#chatty")} onSend={(text) => void send(text).then(focusComposer)}
            onCommand={starterCommand} onHelp={() => { showHelp = true; }} {pose} />
        {/if}
        <ChattyTimeline {events} {active} {canSend} {clock} {proposals} bind:cardDrafts {decisions}
          onSend={(text) => void send(text)} onRetry={(id) => void retry(id)} onOther={() => input?.focus()}
          onDecide={(id, approve, text, note) => void decide(id, approve, text, note)} onNavigate={(e, target) => void navigate(e, target)} />
        {#if working && !liveRun && !applying}
          <p class="my-2 flex items-center gap-2 text-body-sm text-muted-foreground">
            <span class="chatty-pulse h-2 w-2 shrink-0 rounded-full bg-primary" aria-hidden="true"></span>
            {phase === "queued" ? "Waiting for a free slot…" : phase === "tool" ? "Working…" : "Thinking…"}
          </p>
        {/if}
        <div bind:this={bottom} class="h-2"></div>
      </div>

      <div class="chatty-below shrink-0 space-y-2 px-3 empty:hidden">
        {#if unreadOutput}<button type="button" class="chatty-strip" onclick={followLatest}><ArrowDown size={16} aria-hidden="true" />Show new messages</button>{/if}
        {#if pendingCardId && phase === "waiting_confirmation" && !pendingVisible}<button type="button" class="chatty-strip text-primary" onclick={() => void jumpToPending(true)}>Needs your OK: review the change</button>{/if}
        {#if !ready && (events.length > 0 || !$session.data)}
          <p class="pt-2 text-body-sm text-muted-foreground">Chatty can't reach an AI right now{unavailableReason ? `: ${unavailableReason}` : ""}.{draft.trim() ? " Your draft stays here." : ""}{#if $authStore.can("chatty.manage")}{" "}<a class="text-primary underline-offset-4 hover:underline" href={`${base}/settings#chatty`} onclick={(e) => void navigate(e, "/settings#chatty")}>Chatty settings</a>{/if}</p>
        {/if}
        {#if confirmReset}
          {@const running = applying ? "A change is being applied right now. " : phase === "waiting_confirmation" ? "A change is waiting for your OK; it is not made if you go on. " : active ? "Chatty is still working on a request. " : ""}
          <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
          <div class="chatty-confirm-clear pt-2 text-body-sm" role="group" aria-labelledby="chatty-confirm-question" onkeydown={(e) => { if (e.key === "Escape") { e.stopPropagation(); cancelReset(); } }}>
            <p id="chatty-confirm-question">{#if confirmReset === "new"}{running}Start a new chat anyway? The request stops and this conversation moves to your history. {DRAFT_STAYS}{:else}{running}Delete this conversation? It is removed from your history and cannot be restored. {DELETE_KEPT} {DRAFT_STAYS}{/if}</p>
            <div class="mt-2 flex flex-wrap gap-2">
              <Button variant={confirmReset === "clear" ? "destructive" : "outline"} class="chatty-element" disabled={busy} onclick={() => void reset(confirmReset!)}>{confirmReset === "new" ? "Start a new chat" : "Delete conversation"}</Button>
              <Button variant="ghost" class="chatty-element chatty-keep" onclick={cancelReset}>Keep it</Button>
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
  /* On the Chatty page the panel fills the page's conversation column: no shadow, no animation, never modal; the
     conversation keeps a 75ch measure (the conversation slice) while its scroll area spans the column. */
  .chatty-dock.in-page { position: relative; inset: auto; z-index: auto; background: transparent; flex-shrink: 1; width: 100%; height: 100%; min-height: 0; border: 0; border-radius: 0; box-shadow: none; animation: none; padding-bottom: 0; }
  .chatty-dock.in-page > :global(*) { width: 100%; }
  /* On the page the column shows the workspace card, for the current conversation as for an archived one. */
  .chatty-dock.in-page > :global(.chatty-composer) { background: transparent; }
  .chatty-dock.in-page > header, .chatty-dock.in-page > .chatty-below, .chatty-dock.in-page > :global(.chatty-composer) { padding-inline: .75rem max(.75rem, calc(100% - 75ch - .75rem)); }
  .chatty-dock.in-page > .chatty-log { padding-inline: .75rem max(.75rem, calc(100% - 75ch - .75rem)); }
  @media (prefers-reduced-motion: reduce) { .chatty-dock { animation: none; } .chatty-pulse { animation: none; } }
</style>
