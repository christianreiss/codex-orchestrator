<script lang="ts">
  /**
   * Chatty: the single state owner (queries, SSE stream, draft, reading
   * position) for one panel that CSS docks (>= 1440 px), floats (768-1439 px)
   * or turns into a full-screen phone sheet. The panel is non-modal except on
   * phones, so the page stays usable while Chatty helps with it. On the Chatty
   * page (/assistant) the same mounted panel moves into the page's conversation
   * column (dock.slot), so there is never a second conversation or stream.
   */
  import { onMount, tick, untrack } from "svelte";
  import { page } from "$app/state";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { base } from "#lib/utils/base-path.ts";
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { authStore } from "#lib/stores/auth.ts";
  import type { Capability } from "#lib/auth/capabilities.ts";
  import { pageLabel } from "#lib/stores/page-label.ts";
  import { getBreadcrumbs } from "#lib/nav.ts";
  import { api, ApiError } from "#lib/api/client.ts";
  import { chattyKeys, fetchChattyConversations, fetchChattyStatus, fetchChattySession, chattyContext, deleteChattyConversation, startChattyConversation, type ChattyDecision, type ChattyEvent, type Engine } from "#lib/api/chatty.ts";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.ts";
  import { conversationFrames, focusFirstNew, isPlainClick } from "./elements";
  import { chattyDock as dock, draftKey, loadDraft, saveDraft } from "./dock.svelte";
  import { needsYou, cardStateOf, isLive, phaseOf, previewOf, reasonText, retryText, stateCaption, requestState, timeline, DELETE_KEPT, DRAFT_STAYS } from "./presentation";
  import { fade, fly } from "svelte/transition";
  import PaneHeader from "#lib/components/agents/PaneHeader.svelte";
  import { IconAction, StateBlock, StatusDot } from "#lib/components/page/index.ts";
  import { Button, buttonVariants } from "#lib/components/ui/button/index.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { motionMs } from "#lib/utils/motion.ts";
  import { engineLabel } from "#lib/constants/engines.ts";
  import { parseSlash } from "./slash";
  import { mentionPayload, type MentionCandidate } from "./mentions";
  import { ProposalCards } from "./proposals.svelte";
  import { fetchProjects, fetchSkills } from "#lib/api/quicksearch.ts";
  import { hostStatusLabel } from "#lib/api/hosts.ts";
  import type { HostsListResponse } from "#lib/api/types.ts";
  import { accountsApi } from "#lib/api/accounts.ts";
  import { workflowsApi } from "#lib/api/workflows.ts";
  import ChattyMascot, { type MascotPose } from "./ChattyMascot.svelte";
  import OlderMessages from "./OlderMessages.svelte";
  import ChattyStarters from "./ChattyStarters.svelte";
  import ChattyTimeline from "./ChattyTimeline.svelte";
  import ChattyComposer from "./ChattyComposer.svelte";
  import AppWindow from "@lucide/svelte/icons/app-window";
  import ArrowDown from "@lucide/svelte/icons/arrow-down";
  import CircleHelp from "@lucide/svelte/icons/circle-help";
  import Ellipsis from "@lucide/svelte/icons/ellipsis";
  import Maximize2 from "@lucide/svelte/icons/maximize-2";
  import Minimize2 from "@lucide/svelte/icons/minimize-2";
  import Settings from "@lucide/svelte/icons/settings";
  import SquarePen from "@lucide/svelte/icons/square-pen";
  import Trash2 from "@lucide/svelte/icons/trash-2";

  /** One gutter for the conversation and the field under it; the page has room for more. */
  const GUTTER = "px-[min(1rem,5vw)]";
  const qc = useQueryClient();
  let draft = $state("");
  let draftRevision = 0;
  let busy = $state(false);
  let error = $state("");
  let showHelp = $state(false);
  let older = $state<ChattyEvent[]>([]);
  let olderGeneration = $state(0);
  let input = $state<HTMLTextAreaElement>();
  let heading = $state<HTMLHeadingElement | null>(null);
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
  const status = createQuery(() => ({ queryKey: [...chattyKeys.status, $authStore.user?.id], queryFn: fetchChattyStatus, enabled: can, retry: false, refetchOnWindowFocus: true }));
  /** An active run keeps the session and its stream alive while the panel is closed, so the launcher stays honest. */
  let watching = $state(false);
  const session = createQuery(() => ({ queryKey: [...chattyKeys.session, $authStore.user?.id], queryFn: () => fetchChattySession(), enabled: (dock.open || watching) && can, retry: false }));
  const ready = $derived(!!status.data?.ready);
  const active = $derived(session.data?.active ?? null);
  const phase = $derived(phaseOf(active));
  $effect(() => { watching = !!active || !!status.data?.active; });
  const selectionLocked = $derived(busy || !!active || !session.data);
  const events = $derived([...(session.data?.generation === olderGeneration ? older : []), ...(session.data?.events ?? [])].filter((e, i, a) => a.findIndex((x) => x.id === e.id) === i));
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
  const unavailableReason = $derived(reasonText(status.data?.engines.find((e) => e.reason)?.reason));
  const canSend = $derived(ready && !busy && !!session.data && (!active || phase === "waiting_input"));
  const stoppable = $derived(!!active && phase !== "waiting_input");
  const working = $derived(phase === "queued" || phase === "thinking" || phase === "tool");
  /** The header's second line: only what is worth saying. Idle and ready is silence. */
  const caption = $derived(phase === "waiting_confirmation" && pendingExpired ? "The proposal expired" : phase || !ready ? stateCaption(phase, ready) : "");
  /** The live run already shows what it is doing; a bare "Thinking…" covers a request with no step yet. */
  const liveRun = $derived.by(() => { const last = items.at(-1); return last?.type === "activity" && isLive(last.runId, active); });
  const waitingLine = $derived(working && !liveRun && !applying ? (phase === "queued" ? "Waiting for a free slot…" : phase === "tool" ? "Working…" : "Thinking…") : null);
  /** The launcher in the navigation reads the status poll while the panel is closed; the open panel reads its session. */
  const launcherPhase = $derived(active ? phase : (status.data?.active?.phase ?? null));
  const launcherWorking = $derived(launcherPhase === "queued" || launcherPhase === "thinking" || launcherPhase === "tool");
  const launcherNeedsYou = $derived(needsYou(launcherPhase, active ? pendingExpired : false));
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
    : launcherNeedsYou ? "needs-you"
    : troubled ? "trouble"
    : doneFlash && answered ? "done"
    : "idle",
  );

  $effect(() => {
    dock.launcher = !can || !status.data?.visible ? null
      : !ready ? { mark: "offline", note: "no AI access available", pose }
      : launcherNeedsYou ? { mark: "needs-you", note: launcherPhase === "waiting_input" ? "Chatty asked you something" : "a change needs your OK", pose }
      : launcherWorking ? { mark: "working", note: "working", pose }
      : { mark: null, note: "", pose };
    return () => { dock.launcher = null; };
  });

  // Page context: stable route identifiers only, plus the page's own name for the chip.
  const path = $derived(page.url.pathname.replace(base, "") || "/");
  const routeContext = $derived(chattyContext(page.url.pathname));
  // The Chatty page itself is no context worth sending.
  const onChattyPage = $derived(path === "/assistant");
  /** The Chatty page shows an archived conversation (`?c=<generation>`); the current one has its own slot. */
  const archivedOnPage = $derived(onChattyPage && /^\d+$/.test(page.url.searchParams.get("c") ?? ""));
  /** On the page the head names the conversation as its list does (the list's own query, read from the cache). */
  const conversations = createQuery(() => ({ queryKey: chattyKeys.conversations, queryFn: fetchChattyConversations, enabled: false }));
  /** On a narrow Chatty page the head leads back to the list, once there is one. */
  const back = $derived(!dock.slot ? closePanel : conversations.data?.conversations.length === 0 ? undefined : backToList);
  const title = $derived(!dock.slot ? "Chatty" : conversations.data?.conversations.find((c) => c.current)?.title ?? (events.length ? "Current conversation" : "New chat"));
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
    createQuery(() => ({ queryKey: ["chatty", "mentions", key], queryFn: load, enabled: mentionsWanted && can && $authStore.can(capability), staleTime: 60_000, retry: false }));
  // Host state in the hosts table's own words ("Online", "Offline"), never the raw status field.
  const mentionHosts = mentionSource("hosts", "hosts.read", async () => ((await api.get<HostsListResponse>("/admin/hosts")).hosts ?? []).map((h) => ({ kind: "host" as const, id: String(h.id), label: h.fqdn, detail: hostStatusLabel(h) })));
  const mentionAccounts = mentionSource("accounts", "auth.read_metadata", async () => (await accountsApi.list()).accounts.map((a) => ({ kind: "account" as const, id: String(a.id), label: a.label, detail: engineLabel(a.engine) })));
  const mentionProjects = mentionSource("projects", "projects.read", async () => (await fetchProjects()).map((p) => ({ kind: "project" as const, id: p.slug, label: p.slug })));
  const mentionWorkflows = mentionSource("workflows", "workflows.read", async () => (await workflowsApi.list({ status: "active" })).items.map((w) => ({ kind: "workflow" as const, id: w.slug, label: w.slug })));
  const mentionSkills = mentionSource("skills", "content.read", async () => (await fetchSkills()).map((k) => ({ kind: "skill" as const, id: k.slug, label: k.slug })));
  const mentionCandidates = $derived([mentionHosts, mentionAccounts, mentionProjects, mentionWorkflows, mentionSkills].flatMap((q) => q.data ?? []));
  const mentionsLoading = $derived([mentionHosts, mentionAccounts, mentionProjects, mentionWorkflows, mentionSkills].some((q) => q.isFetching && !q.data));

  // Drafts belong to the conversation (INT-8) and survive a reload.
  const key = $derived(draftKey($authStore.user?.id, session.data?.generation));
  /** What comes to an unsent draft goes under it, never over it. */
  function under(text: string, more: string) {
    if (!text.trim() || !more.trim()) return more || text;
    return text.trim() === more.trim() ? text : `${text.trimEnd()}\n${more}`;
  }
  let draftRead = false;
  $effect(() => {
    const k = key;
    if (k) untrack(() => {
      // Until the conversation has loaded nothing knows its kept draft, but text can stand here already.
      const early = draftRead ? "" : draft;
      draftRead = true;
      if (early) { draft = under(loadDraft(k), early); draftChanged(); }
      else if (!draft) draft = loadDraft(k);
    });
  });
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

  /** What had the focus when the panel opened; closing gives it back, or the navigation's launcher takes it. */
  let opener: HTMLElement | null = null;
  async function openPanel(text?: string) {
    if (!can || !status.data?.visible) return;
    if (!dock.open) opener = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
    dock.open = true;
    if (text) { draft = under(draft, text); draftChanged(); }
    await tick();
    // On a phone the sheet's heading takes focus, so the on-screen keyboard does not cover what the operator opened it to read.
    if (dock.phone) heading?.focus(); else input?.focus();
    // A change waiting for the operator takes focus on its safe choice instead, once the conversation is there.
    focusPendingOnOpen = !text;
  }
  let focusPendingOnOpen = $state(false);
  $effect(() => {
    if (!dock.open || !focusPendingOnOpen || !session.data) return;
    focusPendingOnOpen = false;
    if (phase === "waiting_confirmation" && pendingCardId) void tick().then(() => requestAnimationFrame(() => void jumpToPending(true)));
  });
  /** Where the operator was reading when the panel closed; reopening returns there (INT-8). */
  let savedScroll: number | null = null;
  function rememberScroll() { savedScroll = timelineEl && !followingLatest ? timelineEl.scrollTop : null; }
  async function closePanel() {
    // On the Chatty page the conversation is the page; there is nothing to close.
    if (dock.slot) return;
    rememberScroll();
    dock.open = false;
    await tick();
    const visible = (el: HTMLElement | null | undefined) => (el?.isConnected && el.offsetWidth ? el : null);
    (visible(opener) ?? visible([...document.querySelectorAll<HTMLElement>("[data-chatty-launcher]")].find((el) => el.offsetWidth)))?.focus();
    opener = null;
  }
  function toggle() { if (dock.open) void closePanel(); else void openPanel(); }
  async function backToList() {
    await goto(resolve("assistant"), { reset: false });
    await tick();
    document.getElementById("chatty-directory-heading")?.focus();
  }

  /** Client-side navigation keeps the shell and this conversation; the phone sheet minimizes so the destination is visible. */
  async function navigate(event: MouseEvent, target: string) {
    if (!isPlainClick(event)) return;
    event.preventDefault();
    await goto(resolve(target.slice(1)));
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
    if (!message.trim() || !canSend || !session.data) return;
    const generation = session.data.generation;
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
    if (!pendingReset || !session.data || busy) return;
    const kind = pendingReset;
    pendingReset = null;
    void untrack(() => reset(kind));
  });
  async function reset(kind: "new" | "clear") {
    if (!session.data) { pendingReset = kind; return; }
    if (busy) return;
    // An empty conversation has nothing to keep or delete.
    if (!events.length && !active) { confirmReset = null; focusComposer(); return; }
    if (confirmReset !== kind && (kind === "clear" || active || applying)) { confirmReset = kind; return; }
    confirmReset = null;
    const generation = session.data.generation, oldKey = key;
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
    if (!session.data) return;
    decisions = { ...decisions, [id]: { busy: true } };
    const body: ChattyDecision = { generation: session.data.generation, approve };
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
    const count = session.data?.events.length;
    if (dock.open && count) {
      const grew = count > seenCount;
      seenCount = count;
      if (untrack(() => followingLatest)) void tick().then(followLatest);
      else if (grew) unreadOutput = true;
    }
  });
  $effect(() => {
    const el = timelineEl;
    if (!dock.open || !el || savedScroll === null || !session.data) return;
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
      if (!status.data?.visible || dock.slot) return;
      // On the Chatty page the current conversation lives in the page, not in a panel over it.
      if (onChattyPage) void goto(resolve("assistant?c=current")); else toggle();
    };
    // The Chatty page's "New chat" goes through the panel, which asks once while a request still runs.
    const resetFrom = (event: Event) => { const kind = (event as CustomEvent<"new" | "clear">).detail; if (kind === "new" || kind === "clear") void tick().then(() => reset(kind)); };
    window.addEventListener("codex:open-chatty", show);
    window.addEventListener("codex:toggle-chatty", flip);
    window.addEventListener("codex:chatty-reset", resetFrom);
    return () => { window.removeEventListener("codex:open-chatty", show); window.removeEventListener("codex:toggle-chatty", flip); window.removeEventListener("codex:chatty-reset", resetFrom); };
  });
</script>

{#if can && status.data?.visible}
  {#if dock.open}
    {@const sheet = dock.phone && !dock.slot}
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <!-- A complementary landmark beside the page; on phones a modal dialog (an aside may not take role="dialog"). -->
    <svelte:element this={sheet ? "div" : "aside"} bind:this={panelEl} class="chatty-dock" class:wide={dock.wide} class:in-page={!!dock.slot} role={sheet ? "dialog" : undefined} aria-modal={sheet ? "true" : undefined} aria-label="Chatty" onkeydown={panelKeys}>
      <PaneHeader {title} bind:heading onback={back && (() => void back())} closeLabel={dock.slot ? undefined : "Close Chatty"}>
        {#snippet lead()}<span class={cn("grid h-10 w-10 place-items-center", !dock.slot && "max-lg:ml-0.5 lg:-ml-2.5")}><ChattyMascot size={32} {pose} /></span>{/snippet}
        {#snippet line()}<span aria-live="polite" class={cn(requestState(active, pendingExpired)?.tone === "attention" && "font-medium text-warning")}>{caption}</span>{/snippet}
        {#snippet actions()}
          {#if !dock.phone && !dock.slot}<IconAction label={dock.wide ? "Narrow Chatty" : "Widen Chatty"} onclick={() => dock.setWide(!dock.wide)}>{#if dock.wide}<Minimize2 />{:else}<Maximize2 />{/if}</IconAction>{/if}
          <DropdownMenu.Root>
            <DropdownMenu.Trigger class={cn(buttonVariants({ variant: "ghost", size: "icon" }), "text-muted-foreground hover:text-foreground")} aria-label="More Chatty actions" title="More"><Ellipsis class="h-4 w-4" /></DropdownMenu.Trigger>
            <DropdownMenu.Content align="end" class="w-60">
              <DropdownMenu.Item disabled={busy || !session.data} onSelect={() => void reset("new")}><SquarePen size={16} aria-hidden="true" />New chat</DropdownMenu.Item>
              {#if !dock.slot}<DropdownMenu.Item onSelect={() => void goto(resolve("assistant"))}><AppWindow size={16} aria-hidden="true" />Open full page</DropdownMenu.Item>{/if}
              <DropdownMenu.Item onSelect={() => { showHelp = true; }}><CircleHelp size={16} aria-hidden="true" />Commands</DropdownMenu.Item>
              {#if $authStore.can("chatty.manage")}
                <DropdownMenu.Item onSelect={() => void goto(resolve("settings#chatty")).then(() => { if (dock.phone && !dock.slot) dock.open = false; })}><Settings size={16} aria-hidden="true" />Chatty settings</DropdownMenu.Item>
              {/if}
              <DropdownMenu.Separator />
              <DropdownMenu.Item disabled={busy || !session.data} onSelect={() => void reset("clear")}><Trash2 size={16} aria-hidden="true" />Delete conversation…</DropdownMenu.Item>
            </DropdownMenu.Content>
          </DropdownMenu.Root>
        {/snippet}
      </PaneHeader>

      <div class="chatty-middle relative flex min-h-0 flex-1 flex-col">
        <!-- svelte-ignore a11y_no_noninteractive_tabindex (the conversation scrolls, also with the arrow keys) -->
        <div bind:this={timelineEl} onscroll={trackReading} tabindex="0" role="log" aria-label="Chatty conversation"
          class={cn("chatty-log @container/chat relative min-h-0 flex-1 overflow-y-auto overscroll-contain pb-6 outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring", GUTTER, dock.slot && "sm:px-6")}>
          {#if session.data && (session.data.generation === olderGeneration ? olderHasMore : session.data.has_older)}
            <OlderMessages loading={loadingOlder} blocked={busy} failed={!!olderError} onload={() => void more()} />
          {/if}
          {#if session.isPending}
            <div class="mx-auto max-w-[75ch] pt-6"><StateBlock state="loading" rows={4} message="Loading the conversation" /></div>
          {:else if session.error && !session.data}
            <div class="mx-auto max-w-[75ch] pt-6"><StateBlock state="error" message="I couldn't load our conversation." cause={session.error} onRetry={() => void session.refetch()} /></div>
          {:else if events.length === 0}
            <ChattyStarters context={routeContext} {canSend} offline={!ready} offlineReason={unavailableReason}
              settingsHref={$authStore.can("chatty.manage") ? resolve("settings#chatty") : null} onSettings={(e) => void navigate(e, "/settings#chatty")} onSend={(text) => void send(text).then(focusComposer)}
              onCommand={starterCommand} onHelp={() => { showHelp = true; }} {pose} />
          {/if}
          <ChattyTimeline {events} {active} {canSend} {clock} {proposals} waiting={waitingLine} compact={!dock.phone && !dock.slot} bind:cardDrafts {decisions}
            onSend={(text) => void send(text)} onRetry={(id) => void retry(id)} onOther={() => input?.focus()}
            onDecide={(id, approve, text, note) => void decide(id, approve, text, note)} onNavigate={(e, target) => void navigate(e, target)} />
          <div bind:this={bottom}></div>
        </div>
        {#if pendingCardId && phase === "waiting_confirmation" && !pendingVisible}{@render jump("Needs your OK", () => void jumpToPending(true), true)}
        {:else if !followingLatest && unreadOutput}{@render jump("New messages", followLatest)}
        {:else if !followingLatest && events.length}
          <button type="button" transition:fade={{ duration: motionMs(150) }} onclick={followLatest} aria-label="Go to the latest message" title="Go to the latest message"
            class="absolute bottom-3 right-3 grid h-9 w-9 place-items-center rounded-full bg-popover text-muted-foreground shadow-pop outline-hidden transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"><ArrowDown class="h-4 w-4" aria-hidden="true" /></button>
        {/if}
      </div>

      <div class={cn("shrink-0 pb-[max(0.25rem,env(safe-area-inset-bottom))] pt-2", GUTTER, dock.slot && "sm:px-6")}>
        <div class="mx-auto max-w-[75ch]">
          {#if !ready && (events.length > 0 || !session.data)}
            <p class="mb-2 px-3 text-body-sm text-muted-foreground">Chatty can't reach an AI right now{unavailableReason ? `: ${unavailableReason}` : ""}.{draft.trim() ? " Your draft stays here." : ""}{#if $authStore.can("chatty.manage")}{" "}<a class="link" href={resolve("settings#chatty")} onclick={(e) => void navigate(e, "/settings#chatty")}>Chatty settings</a>{/if}</p>
          {/if}
          {#if confirmReset}
            {@const running = applying ? "A change is being applied right now. " : phase === "waiting_confirmation" ? "A change is waiting for your OK; it is not made if you go on. " : active ? "Chatty is still working on a request. " : ""}
            <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
            <div class="chatty-confirm-clear mb-2 rounded-xl bg-popover p-4 text-body shadow-pop" role="group" aria-labelledby="chatty-confirm-question" onkeydown={(e) => { if (e.key === "Escape") { e.stopPropagation(); cancelReset(); } }} in:fly={{ y: 6, duration: motionMs(150) }}>
              <p id="chatty-confirm-question">{#if confirmReset === "new"}{running}Start a new chat anyway? The request stops and this conversation moves to your history. {DRAFT_STAYS}{:else}{running}Delete this conversation? It is removed from your history and cannot be restored. {DELETE_KEPT} {DRAFT_STAYS}{/if}</p>
              <div class="mt-3 flex flex-wrap justify-end gap-2">
                <Button variant="ghost" class="chatty-keep" onclick={cancelReset}>Keep it</Button>
                <Button variant={confirmReset === "clear" ? "destructive" : "outline"} disabled={busy} onclick={() => void reset(confirmReset!)}>{confirmReset === "new" ? "Start a new chat" : "Delete conversation"}</Button>
              </div>
            </div>
          {/if}
          {#if error || (session.error && session.data)}<p class="mb-2 px-3 text-body-sm text-destructive" role="alert">{error || session.error?.message}</p>{/if}
          <ChattyComposer bind:draft bind:input bind:mentions {mentionCandidates} {mentionsLoading} {contextLabel} {canSend} {stoppable} {busy} answering={phase === "waiting_input"}
            offline={!ready} notLoaded={!session.data} waiting={phase === "waiting_confirmation"} {applying} expiredProposal={pendingExpired}
            engines={status.data.engines} selection={session.data?.selection} {selectionLocked} {showHelp}
            onDraft={draftChanged} onSubmit={(text) => void send(text, true)} onStop={() => void stop()} onMentionsWanted={() => { mentionsWanted = true; }}
            onDropContext={() => { contextDroppedFor = page.url.pathname; }} onSelect={(engine, model) => void select(engine, model)} onCloseHelp={() => { showHelp = false; }} />
        </div>
      </div>
    </svelte:element>
  {/if}
{/if}

{#snippet jump(text: string, onclick: () => void, attention = false)}
  <button type="button" transition:fade={{ duration: motionMs(150) }} {onclick}
    class="absolute bottom-3 left-1/2 inline-flex min-h-9 -translate-x-1/2 items-center gap-2 whitespace-nowrap rounded-full bg-popover px-3.5 text-body-sm font-medium shadow-pop outline-hidden transition-colors hover:bg-secondary focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11">
    {#if attention}<StatusDot state="attention" />{/if}{text}<ArrowDown class="h-3.5 w-3.5" aria-hidden="true" />
  </button>
{/snippet}

<style>
  /* Overlay (768-1439 px, and wide below 1680 px): a floating, non-modal panel beside the window's edge.
     Menus and dialogs (z-50) stand over it, the phone's tab bar (z-40) under it. */
  .chatty-dock { position: fixed; z-index: 45; top: .5rem; right: .5rem; bottom: .5rem; width: min(400px, calc(100vw - 1.5rem)); display: flex; flex-direction: column; overflow: hidden; border-radius: calc(var(--radius) + 4px); background: hsl(var(--background)); color: hsl(var(--foreground)); box-shadow: var(--shadow-pop); animation: chatty-open 200ms var(--ease); }
  .chatty-dock.wide { width: min(560px, calc(100vw - 1.5rem)); }
  @keyframes chatty-open { from { opacity: 0; transform: translateX(.5rem); } }
  /* Docked (>= 1440 px; wide from 1680 px): a second panel on the canvas that pushes main and keeps >= 784 px for it. */
  @media (min-width: 1440px) {
    .chatty-dock:not(.wide) { position: relative; inset: auto; z-index: auto; flex-shrink: 0; margin: .5rem .5rem .5rem 0; width: 400px; box-shadow: var(--shadow-panel); }
  }
  @media (min-width: 1680px) {
    .chatty-dock.wide { position: relative; inset: auto; z-index: auto; flex-shrink: 0; margin: .5rem .5rem .5rem 0; width: 560px; box-shadow: var(--shadow-panel); }
  }
  /* Phone (< 768 px): a full-screen modal sheet; the shell behind it is inert. */
  @media (max-width: 767px) {
    .chatty-dock, .chatty-dock.wide { inset: 0; width: auto; border-radius: 0; box-shadow: none; padding-top: env(safe-area-inset-top); }
  }
  /* Short viewports (landscape phones, zoomed windows): the whole column scrolls instead of squeezing the conversation to nothing. */
  @media (max-height: 420px) {
    .chatty-dock { overflow-y: auto; }
    .chatty-middle { flex: none; min-height: 14rem; }
  }
  /* On the Chatty page the panel is the page's conversation column. */
  .chatty-dock.in-page { position: relative; inset: auto; z-index: auto; margin: 0; padding: 0; width: 100%; height: 100%; min-height: 0; flex-shrink: 1; border-radius: 0; background: transparent; box-shadow: none; animation: none; }
  @media (prefers-reduced-motion: reduce) { .chatty-dock { animation: none; } }
</style>
