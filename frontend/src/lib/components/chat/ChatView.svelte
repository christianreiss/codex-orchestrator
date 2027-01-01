<script lang="ts">
  /**
   * One conversation: its messages, the answer as it arrives, and the composer. Without an id it is the new
   * conversation; the first message creates it under an id made here, so an uncertain send is safe to repeat.
   */
  import ArrowDown from "@lucide/svelte/icons/arrow-down";
  import Brain from "@lucide/svelte/icons/brain";
  import Ellipsis from "@lucide/svelte/icons/ellipsis";
  import List from "@lucide/svelte/icons/panel-left";
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { tick, untrack } from "svelte";
  import { MediaQuery } from "svelte/reactivity";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { EXPORTS, exportConversation, type ExportFormat } from "#lib/chat/export.ts";
  import { pushOn } from "#lib/chat/push.ts";
  import { formatDateTime } from "#lib/utils/format.ts";
  import { StateBlock } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { ApiError } from "#lib/api/client.ts";
  import { toast } from "svelte-sonner";
  import { chatApi, chatKeys, conversationQuery, eventsUrl, type ConversationDetail, type FileRef, type Message, type Mode, type Selection } from "#lib/api/chat.ts";
  import { emptyRun, followRun, reduceRun, type RunState, type StreamState } from "#lib/chat/stream.ts";
  import { resolveSelection } from "#lib/chat/selection.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { PRODUCT_NAME } from "#lib/product.ts";
  import ChatComposer from "./ChatComposer.svelte";
  import ChatMessage from "./ChatMessage.svelte";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import TalkView from "./TalkView.svelte";
  import { startVoice, stopVoice, voice } from "./voice.svelte.ts";
  import { voicePrefs } from "#lib/chat/voice-prefs.ts";
  import DocumentPanel from "./DocumentPanel.svelte";
  import FilesSheet from "./FilesSheet.svelte";
  import Files from "@lucide/svelte/icons/files";
  import { IconAction } from "#lib/components/page/index.ts";
  import { conversationFiles, modeOf, newDocument } from "#lib/chat/parts.ts";
  import { mergeActions } from "#lib/chat/actions.ts";
  import { agentLine, waitingLine } from "#lib/chat/agents.ts";
  import { useUnread } from "./unread.svelte.ts";
  import { reasonText } from "./text.ts";
  import { chatUi, offered } from "./state.svelte.ts";

  let { id = null }: { id?: string | null } = $props();

  const qc = useQueryClient();
  const auth = $derived($authStore);
  const may = $derived(auth.can("chat.use"));
  const status = createQuery(() => ({ queryKey: chatKeys.status, queryFn: chatApi.status, enabled: may, retry: false, refetchOnWindowFocus: true }));
  const on = $derived(!!status.data?.enabled);
  const detail = createQuery(() => ({ ...conversationQuery(id ?? ""), enabled: may && on && !!id }));
  const settings = createQuery(() => ({ queryKey: chatKeys.settings, queryFn: chatApi.settings, enabled: may && on && !id }));

  const conversation = $derived(id ? detail.data?.conversation : undefined);
  const run = $derived(id ? detail.data?.run ?? null : null);
  const runId = $derived(run?.id ?? null);
  const title = $derived(id ? conversation?.title || "New chat" : "New chat");
  const missing = $derived(detail.error instanceof ApiError && detail.error.status === 404);

  // --- the live answer ---------------------------------------------------
  let live = $state.raw<{ run: string; state: RunState } | null>(null);
  let connection = $state<StreamState>("live");
  let announce = $state("");

  $effect(() => {
    const current = runId;
    const at = id;
    if (!current || !at) return;
    return untrack(() => {
      let state = emptyRun();
      let frame = 0;
      connection = "live";
      let lost: ReturnType<typeof setTimeout> | undefined;
      // A blink is not worth a sentence: it is said once the stream has been gone for a moment.
      const connected = (next: StreamState) => {
        clearTimeout(lost);
        if (next === "live") connection = next;
        else lost = setTimeout(() => (connection = next), 1500);
      };
      // At most one redraw a frame, however fast the words arrive.
      const show = () => { frame = 0; live = { run: current, state }; };
      let stop: (() => void) | null = null;
      const start = () => {
        stop = followRun({
          url: eventsUrl(current),
          lastEventId: state.lastId || null,
          onState: connected,
          onGone: () => void detail.refetch(),
          onEvent: (event) => {
            state = reduceRun(state, event);
            if (state.done) { cancelAnimationFrame(frame); finish(at, state.done); }
            else frame ||= requestAnimationFrame(show);
          },
        });
      };
      start();
      // With notifications on, a hidden page lets go so that the server knows nobody looks and can say so.
      let idle: ReturnType<typeof setTimeout> | undefined;
      const look = () => {
        clearTimeout(idle);
        if (document.visibilityState === "hidden") {
          if (pushOn()) idle = setTimeout(() => { stop?.(); stop = null; clearTimeout(lost); connection = "live"; }, 10_000);
        } else if (!stop) {
          start();
          void detail.refetch();
        }
      };
      document.addEventListener("visibilitychange", look);
      look();
      return () => { stop?.(); clearTimeout(lost); clearTimeout(idle); document.removeEventListener("visibilitychange", look); cancelAnimationFrame(frame); live = null; };
    });
  });

  /** The conversation whose answer came to its end here and was not reported as seen yet. */
  let ended = $state<string | null>(null);
  function finish(at: string, message: Message) {
    qc.setQueryData<ConversationDetail>(chatKeys.conversation(at), (old) => old && ({ ...old, run: null, messages: old.messages.map((m) => (m.id === message.id ? message : m)) }));
    announce = message.status === "complete" ? "Answer finished" : "Answer ended";
    ended = at;
    // A research hands its report over with the finished answer.
    offer(at, qc.getQueryData<ConversationDetail>(chatKeys.conversation(at))?.messages ?? [], message.id);
    void qc.invalidateQueries({ queryKey: chatKeys.all });
  }

  const messages = $derived.by<Message[]>(() => {
    const stored = id ? detail.data?.messages ?? [] : [];
    if (!run) return stored;
    const parts = live?.run === run.id && live.state.lastId > 0 ? live.state.parts.filter(Boolean) : null;
    // A card decided while the answer is still written is newer in the stored message than in the stream.
    return stored.map((m) => (m.id === run.message_id ? { ...m, status: "running", parts: parts ? mergeActions(parts, m.parts) : m.parts } : m));
  });

  // --- documents and files -------------------------------------------------
  const documents = $derived(id ? detail.data?.documents ?? [] : []);
  const files = $derived(conversationFiles(messages));
  const cards = $derived(messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "action" ? [p.action] : []))));
  const written = $derived(messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "document" ? [p.document] : []))));
  const panel = $derived(id && chatUi.document?.conversation === id ? chatUi.document : null);
  /** The newest version of the open document that the conversation knows of. */
  const panelVersion = $derived(!panel ? 0 : Math.max(0, ...documents.filter((d) => d.id === panel.id).map((d) => d.version),
    ...messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "document" && p.document.id === panel.id ? [p.document.version] : [])))));
  // A document that appears while the answer is written opens beside it, once.
  $effect(() => {
    if (id && run) offer(id, messages, run.message_id);
  });
  function offer(at: string, shown: Message[], answer: string) {
    const found = newDocument(shown, answer, offered);
    if (!found) return;
    offered.add(found.id);
    // On a small screen it would cover a talk; there it shows as a chip.
    if (untrack(() => narrow.current && voice.run?.mode === "talk")) return;
    if (!untrack(() => chatUi.unsaved)) chatUi.document = { conversation: at, id: found.id, version: null };
  }
  let row = $state(0);
  const narrow = new MediaQuery("max-width: 1023px");

  // --- what arrives by itself ----------------------------------------------
  const unread = useUnread(() => id);
  const waiting = $derived(!run && conversation?.waiting_for.length ? waitingLine(conversation.waiting_for) : "");
  let known: string | null = null;
  $effect(() => {
    if (!detail.data) return;
    const last = detail.data.messages.findLast((m) => m.role === "agent");
    if (known !== null && last && last.id !== known) announce = agentLine(last.from);
    known = last?.id ?? "";
  });
  /** Opened or arrived while somebody looks: the server is told once. */
  let telling = false;
  $effect(() => {
    if (!id || !conversation?.unread || !unread.looking || telling) return;
    const at = id;
    telling = true;
    void chatApi.seen(at)
      .then(async () => {
        qc.setQueryData<ConversationDetail>(chatKeys.conversation(at), (old) => old && { ...old, conversation: { ...old.conversation, unread: false } });
        await qc.invalidateQueries({ queryKey: chatKeys.lists });
        telling = false;
      })
      // Refused or unreachable: the next look or the next change tries again.
      .catch(() => setTimeout(() => (telling = false), 10_000));
  });

  /** An answer that ended on the screen: said at once, or the server tells the user's other devices. */
  $effect(() => {
    if (!ended || ended !== id || !unread.looking) return;
    ended = null;
    void chatApi.seen(id).catch(() => {});
  });

  // --- who answers -------------------------------------------------------
  let picked = $state<Selection | null>(null);
  /** Who answers next in this conversation; null is a new one. */
  const selectionIn = (at: ConversationDetail | null | undefined) => (status.data ? resolveSelection(status.data, picked, at?.conversation.selection, at?.messages.findLast((m) => m.selection)?.selection, at === null ? settings.data?.selection : null) : null);
  const selection = $derived(selectionIn(id ? detail.data : null));
  async function select(next: Selection) {
    picked = next;
    if (!id) return;
    await chatApi.update(id, { selection: next }).catch(() => {});
    void qc.invalidateQueries({ queryKey: chatKeys.conversation(id) });
  }
  const NO_MEMORY = "Memory is off. This chat uses no memories and nothing from your other chats, and they learn nothing from it.";
  const SEARCH_KEY = "iris.chat.web-search";
  let webSearch = $state((() => { try { return localStorage.getItem(SEARCH_KEY) !== "off"; } catch { return true; } })());
  function setWebSearch(next: boolean) {
    webSearch = next;
    try { localStorage.setItem(SEARCH_KEY, next ? "on" : "off"); } catch { /* kept for this visit only */ }
  }
  const searching = (engine: string) => webSearch && !!status.data?.engines.find((e) => e.engine === engine)?.web_search;

  // --- the switches of one conversation: fleet admin and memory -------------
  /** What is being switched; a message waits for it, so that its answer already follows the switch. */
  let switching: Promise<void> | null = null;
  function switchTo(change: { fleet_admin: boolean } | { memory_off: boolean }, name: string) {
    const at = id!, before = { fleet_admin: !!conversation?.fleet_admin, memory_off: !!conversation?.memory_off };
    const mark = (to: Partial<typeof before>) => qc.setQueryData<ConversationDetail>(chatKeys.conversation(at), (old) => old && { ...old, conversation: { ...old.conversation, ...to } });
    failure = "";
    mark(change);
    const saving = chatApi.update(at, change).then(() => {}, (cause) => { mark("memory_off" in change ? { memory_off: before.memory_off } : { fleet_admin: before.fleet_admin }); failure = `${name} not switched: ${words(cause)}`; });
    switching = Promise.all([switching, saving]).then(() => {});
  }
  /** Off in every new one. */
  let freshAdmin = $state(false);
  const admin = $derived(!!status.data?.fleet_admin && (id ? !!conversation?.fleet_admin : freshAdmin));
  function setAdmin(next: boolean) {
    if (next) toast("CLAWD-M0DE on", { description: "This chat now reads and changes your fleet. Every change waits for your click." });
    if (!id) { freshAdmin = next; return; }
    switchTo({ fleet_admin: next }, "Fleet admin");
  }
  /** On in every new one. */
  let freshMemoryOff = $state(false);
  const memoryOff = $derived(id ? !!conversation?.memory_off : freshMemoryOff);
  function setMemoryOff(next: boolean) {
    if (id) switchTo({ memory_off: next }, "Memory");
    else freshMemoryOff = next;
  }

  // --- projects and temporary chats ---------------------------------------
  const wanted = $derived(id ? null : page.url.searchParams.get("project"));
  const projectId = $derived(id ? conversation?.project_id ?? null : wanted);
  const projects = createQuery(() => ({ queryKey: chatKeys.projects, queryFn: chatApi.projects, enabled: may && on && !!projectId }));
  const project = $derived(projects.data?.projects.find((p) => p.id === projectId) ?? null);
  let temporary = $state(false);
  let keeping = $state(false);
  async function keep() {
    keeping = true;
    failure = "";
    try {
      await chatApi.update(id!, { temporary: false });
      await qc.invalidateQueries({ queryKey: chatKeys.all });
    } catch (cause) {
      failure = `Not kept: ${words(cause)}`;
    }
    keeping = false;
  }
  let discarding = $state(false);
  async function discard() {
    discarding = false;
    failure = "";
    try {
      await chatApi.remove(id!);
      await goto(resolve("chat"), { reset: false });
      qc.removeQueries({ queryKey: chatKeys.conversation(id!) });
      void qc.invalidateQueries({ queryKey: chatKeys.lists });
    } catch (cause) {
      failure = `Not deleted: ${words(cause)}`;
    }
  }
  async function save(format: ExportFormat) {
    failure = "";
    try { await exportConversation(id!, title, format); }
    catch (cause) { failure = `Not exported: ${words(cause)}`; }
  }

  // --- a found message ------------------------------------------------------
  const target = $derived(id ? page.url.searchParams.get("message") : null);
  let sought: string | null = null;
  $effect(() => {
    const wantedMessage = target;
    if (!wantedMessage) { sought = null; return; }
    if (!detail.data || sought === wantedMessage) return;
    sought = wantedMessage;
    untrack(() => void show(wantedMessage));
  });
  async function show(messageId: string) {
    atEnd = false;
    // It may stand on another branch than the one on show.
    if (!detail.data!.messages.some((m) => m.id === messageId)) await branch(messageId);
    await tick();
    const node = scroller?.querySelector<HTMLElement>(`[data-message="${CSS.escape(messageId)}"]`);
    if (node) {
      node.scrollIntoView({ block: "center" });
      // Reachable for this visit only, and marked so that the eye finds it too.
      node.tabIndex = -1;
      node.classList.add("rounded-lg", "outline-hidden", "ring-2", "ring-primary/40", "focus-visible:ring-ring");
      node.focus({ preventScroll: true });
    }
    // Picking the same hit again finds it again.
    await goto(resolve(`chat/${id}`), { replace: true, reset: false });
  }

  // A document handed over leaves a card under the newest answer: the conversation goes to it.
  $effect(() => {
    const card = chatUi.reveal;
    if (!card || !cards.some((a) => a.id === card)) return;
    chatUi.reveal = null;
    // On a small screen the document covers the conversation.
    if (narrow.current) chatUi.document = null;
    // At the end, so that the agent's answer is followed when it comes.
    atEnd = true;
    void tick().then(() => {
      const node = scroller?.querySelector<HTMLElement>(`[data-action="${CSS.escape(card)}"]`);
      toEnd();
      node?.scrollIntoView({ block: "nearest" });
      // After the dialog has given the keyboard back.
      setTimeout(() => node?.focus({ preventScroll: true }), 100);
    });
  });

  // --- sending -------------------------------------------------------------
  let busy = $state(false);
  let failure = $state("");
  /** The ids of a send that may or may not have arrived: the same words go again under the same ids. */
  let pending: { signature: string; conversation: string; message: string } | null = null;
  const words = (cause: unknown) => (cause instanceof ApiError && cause.code === "chat_run_active" ? "An answer is still running." : cause instanceof Error ? cause.message : "Could not send");

  /** The conversation as it stands: read first when it is not here yet or may have moved on. Offline that fails instead of waiting. */
  const latest = (at: string) => qc.fetchQuery({ ...conversationQuery(at), networkMode: "always" });

  /** `edited` is the question these words replace; without it they follow the newest message. */
  async function post(text: string, files: FileRef[], mode: Mode, edited?: Message): Promise<boolean> {
    // The page may show another conversation before this is through.
    const to = id;
    let chosen = selection;
    if (!chosen || busy) return false;
    const signature = JSON.stringify([to, edited?.id ?? null, text, files.map((f) => f.id), mode]);
    if (pending?.signature !== signature) pending = { signature, conversation: to ?? crypto.randomUUID(), message: crypto.randomUUID() };
    const { conversation: at, message: clientId } = pending;
    busy = true;
    failure = "";
    try {
      await switching;
      let parent = edited?.parent_id ?? null;
      if (!to) await chatApi.create(at, chosen, { project_id: wanted, temporary, fleet_admin: freshAdmin, memory_off: freshMemoryOff });
      else if (!edited) {
        // Behind anything but the newest message the words would begin a second branch and hide the rest.
        const read = await latest(to);
        parent = read.messages.at(-1)?.id ?? null;
        chosen = selectionIn(read) ?? chosen;
      }
      const sent = await chatApi.send(at, { client_message_id: clientId, parent_id: parent, text, files: files.map((f) => f.id), selection: chosen, web_search: mode === "research" || searching(chosen.engine), mode });
      pending = null;
      atEnd = true;
      const now = new Date().toISOString();
      qc.setQueryData<ConversationDetail>(chatKeys.conversation(at), (old) => {
        const kept = old?.messages ?? [];
        // Where the server put it: words that had arrived before are in there already.
        const cut = kept.findIndex((m) => m.parent_id === sent.message.parent_id);
        return {
          conversation: old?.conversation ?? { id: at, title: "", selection: chosen, pinned: false, archived: false, created_at: now, updated_at: now, running: true, unread: false, waiting_for: [], project_id: wanted, temporary_until: temporary ? new Date(Date.now() + 86_400_000).toISOString() : null, fleet_admin: admin, memory_off: freshMemoryOff },
          messages: [...(cut < 0 ? kept : kept.slice(0, cut)), sent.message, sent.answer],
          run: sent.run,
          documents: old?.documents ?? [],
        };
      });
      void qc.invalidateQueries({ queryKey: chatKeys.all });
      if (!to) await goto(resolve(`chat/${at}`), { reset: false });
      return true;
    } catch (cause) {
      failure = `Not sent: ${words(cause)}`;
      return false;
    } finally {
      busy = false;
    }
  }
  const onEdit = (message: Message, text: string) => post(text, message.files, modeOf(messages[messages.indexOf(message) + 1]), message);

  async function retry(message: Message, other?: Selection) {
    const chosen = other ?? selection;
    if (!id || !chosen || busy) return;
    busy = true;
    failure = "";
    try {
      const sent = await chatApi.retry(id, message.id, { client_message_id: crypto.randomUUID(), selection: chosen, web_search: modeOf(message) === "research" || searching(chosen.engine), mode: modeOf(message) });
      atEnd = true;
      qc.setQueryData<ConversationDetail>(chatKeys.conversation(id), (old) => {
        if (!old) return old;
        const cut = old.messages.findIndex((m) => m.id === message.id);
        return { ...old, messages: [...old.messages.slice(0, cut < 0 ? old.messages.length : cut), sent.answer], run: sent.run };
      });
      void qc.invalidateQueries({ queryKey: chatKeys.all });
    } catch (cause) {
      failure = `Not sent: ${words(cause)}`;
    } finally {
      busy = false;
    }
  }

  async function branch(messageId: string) {
    if (!id) return;
    failure = "";
    try {
      const shown = await chatApi.branch(id, messageId);
      qc.setQueryData(chatKeys.conversation(id), shown);
    } catch (cause) {
      failure = `Could not show that version: ${words(cause)}`;
    }
  }

  async function stop() {
    if (!run) return;
    try { await chatApi.stop(run.id); }
    catch (cause) { failure = `Could not stop: ${words(cause)}`; }
  }

  // --- scrolling -------------------------------------------------------------
  let atEnd = $state(true);
  let scroller = $state<HTMLElement>();
  const toEnd = () => scroller?.scrollTo({ top: scroller.scrollHeight });
  function onscroll() { atEnd = scroller!.scrollHeight - scroller!.scrollTop - scroller!.clientHeight < 40; }
  /** Follows the answer while the reader is at its end; a reader who scrolled up is left where they are. */
  function follow(node: HTMLElement) {
    const box = node.parentElement!;
    const observer = new ResizeObserver(() => { if (atEnd) box.scrollTop = box.scrollHeight; });
    observer.observe(node);
    observer.observe(box);
    return () => observer.disconnect();
  }
  $effect(() => { void id; untrack(() => { atEnd = !page.url.searchParams.has("message"); picked = null; failure = ""; }); });

  // --- talking ---------------------------------------------------------------
  const talking = $derived(voice.run?.mode === "talk" && voice.run.path === page.url.pathname);
  /** Called in the click. The messages arrive in the conversation as always; this only starts and ends. */
  function talk() {
    if (!selection) return;
    const here = id;
    let chosen = selection;
    const options = { project_id: wanted, temporary, fleet_admin: freshAdmin, memory_off: freshMemoryOff };
    let at = here;
    let made = !!here;
    failure = "";
    startVoice({
      mode: "talk", path: page.url.pathname,
      start: async (move) => {
        at ??= crypto.randomUUID();
        if (!made) {
          await chatApi.create(at, chosen, options);
          made = true;
          void qc.invalidateQueries({ queryKey: chatKeys.all });
          const to = resolve(`chat/${at}`);
          if (move(to)) await goto(to, { reset: false });
        } else if (here) {
          chosen = selectionIn(await latest(here)) ?? chosen;
        }
        return { type: "start", mode: "talk", conversation_id: at, selection: chosen, web_search: searching(chosen.engine), ...voicePrefs() };
      },
      answer: () => void qc.invalidateQueries({ queryKey: chatKeys.all }),
    });
  }
  async function endTalk() {
    stopVoice();
    void qc.invalidateQueries({ queryKey: chatKeys.all });
    await tick();
    (document.querySelector<HTMLElement>('[aria-label="Talk"]') ?? field)?.focus();
  }

  // --- module ---------------------------------------------------------------
  let turning = $state(false);
  let turnFailed = $state("");
  async function turnOn() {
    turning = true;
    turnFailed = "";
    try { await chatApi.setModule({ enabled: true }); await qc.invalidateQueries({ queryKey: chatKeys.all }); }
    catch (cause) { turnFailed = `Not saved: ${words(cause)}`; }
    turning = false;
  }

  let composer = $state<{ add: (files: File[]) => void }>();
  let field = $state<HTMLTextAreaElement | null>(null);
  let dragging = $state(false);
  const ready = $derived(!!status.data?.enabled && !!status.data.available);
  const fresh = $derived(!id);
  const greeting = $derived.by(() => {
    const hour = new Date().getHours();
    const part = hour < 5 ? "Good evening" : hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
    const name = (auth.user?.name ?? "").split(/\s+/)[0];
    return name ? `${part}, ${name}` : part;
  });
  $effect(() => { if (fresh && field && matchMedia("(pointer: fine)").matches) field.focus(); });

  const hasFiles = (event: DragEvent) => !!event.dataTransfer?.types.includes("Files");
</script>

<svelte:head><title>{unread.count ? `(${unread.count}) ` : ""}{title} · {PRODUCT_NAME}</title></svelte:head>

<div class="flex h-full min-h-0 min-w-0" bind:clientWidth={row}>
<!-- svelte-ignore a11y_no_static_element_interactions -- dropping files is a shortcut; the Attach button does the same -->
<div class="relative flex h-full min-h-0 min-w-0 flex-1 flex-col" inert={narrow.current && !!panel}
  ondragover={(event) => { if (hasFiles(event) && ready) { event.preventDefault(); dragging = true; } }}
  ondragleave={(event) => { if (!(event.currentTarget as Node).contains(event.relatedTarget as Node | null)) dragging = false; }}
  ondrop={(event) => { if (!hasFiles(event) || !ready) return; event.preventDefault(); dragging = false; composer?.add(Array.from(event.dataTransfer!.files)); }}>
  <header class="flex min-h-13 shrink-0 flex-wrap items-center gap-x-2 px-3 pt-[env(safe-area-inset-top)] md:px-6">
    <Button variant="ghost" size="icon" class="-ml-1 md:hidden pointer-coarse:h-11 pointer-coarse:w-11" aria-label="All conversations" onclick={() => (chatUi.list = true)}><List class="h-5 w-5" aria-hidden="true" /></Button>
    {#if project && !fresh}
      <a class="max-w-[40%] shrink-0 truncate rounded-md text-body text-muted-foreground outline-hidden hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:flex pointer-coarse:min-h-11 pointer-coarse:items-center" href={resolve(`chat/project/${project.id}`)}>{project.name}</a>
      <span class="text-muted-foreground" aria-hidden="true">/</span>
    {/if}
    <h1 class={["min-w-12 flex-1 truncate text-h3", fresh && "text-muted-foreground"]}>{title}</h1>
    {#if (fresh ? ready && !temporary : conversation && !conversation.temporary_until)}
      <label class="ml-auto flex min-h-8 shrink-0 items-center gap-2 text-body-sm text-muted-foreground pointer-coarse:min-h-11" title="What you told other chats, and what they may know of this one">
        <Brain class="h-4 w-4 sm:hidden" aria-hidden="true" /><span class="max-sm:hidden">Memory</span><Switch checked={!memoryOff} onCheckedChange={(next) => setMemoryOff(!next)} aria-label="Memory" />
      </label>
    {/if}
    {#if fresh && ready}
      <label class="ml-auto flex min-h-8 shrink-0 items-center gap-2 text-body-sm text-muted-foreground pointer-coarse:min-h-11">Temporary<Switch bind:checked={temporary} aria-label="Temporary chat" /></label>
    {/if}
    {#if conversation?.temporary_until}
      <DropdownMenu.Root>
        <DropdownMenu.Trigger class="grid h-9 w-9 shrink-0 place-items-center rounded-md text-muted-foreground outline-hidden hover:bg-secondary hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:h-11 pointer-coarse:w-11" aria-label="Chat actions" title="Chat actions"><Ellipsis class="h-4 w-4" aria-hidden="true" /></DropdownMenu.Trigger>
        <DropdownMenu.Content align="end" class="w-40">
          {#each EXPORTS as entry (entry.format)}<DropdownMenu.Item onSelect={() => void save(entry.format)}>{entry.label}</DropdownMenu.Item>{/each}
          <DropdownMenu.Separator />
          <DropdownMenu.Item class="text-destructive" onSelect={() => (discarding = true)}>Delete now</DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Root>
    {/if}
    {#if documents.length || files.length}
      <IconAction label="Documents and files" onclick={() => (chatUi.files = true)}><Files aria-hidden="true" /></IconAction>
    {/if}
  </header>

  <div class="relative flex min-h-0 flex-1 flex-col">
  <div class="contents" inert={talking}>
  {#if !may}
    <StateBlock state="denied" capability="chat.use" />
  {:else if status.isError && !status.data}
    <div class="px-4 md:px-6"><StateBlock state="error" message="Could not load the chat" cause={status.error} onRetry={() => void status.refetch()} /></div>
  {:else if !status.data}
    <div class="mx-auto w-full max-w-[75ch] px-4"><StateBlock state="loading" message="Loading the chat" rows={3} tail={false} /></div>
  {:else if !status.data.enabled}
    <StateBlock state="disabled" message="Chat is off" description={auth.can("settings.manage") ? "Turn it on to start a conversation." : "An owner or admin can turn it on."}>
      {#snippet action()}
        {#if auth.can("settings.manage")}<Button disabled={turning} onclick={turnOn}>Turn on chat</Button>{#if turnFailed}<p class="mt-2 text-body-sm text-destructive" role="alert">{turnFailed}</p>{/if}{/if}
      {/snippet}
    </StateBlock>
  {:else if missing}
    <StateBlock state="empty" message="This conversation does not exist" description="It may have been deleted.">
      {#snippet action()}<Button variant="outline" href={resolve("chat")}>New chat</Button>{/snippet}
    </StateBlock>
  {:else}
    {#if fresh}
      <div class="min-h-0 flex-1"></div>
      {#if ready}<p class="px-4 pb-6 text-center text-h1">{greeting}</p>{/if}
      {#if temporary}<p class="px-4 pb-4 text-center text-body-sm text-muted-foreground">A temporary chat is not listed, searched or remembered, and is deleted after 24 hours unless you keep it.</p>
      {:else if memoryOff && ready}<p class="px-4 pb-4 text-center text-body-sm text-muted-foreground">{NO_MEMORY}</p>{/if}
    {:else}
      <div bind:this={scroller} {onscroll} class="min-h-0 flex-1 overflow-y-auto overscroll-contain [overflow-anchor:none]" data-testid="chat-scroll">
        <div {@attach follow} class="mx-auto flex w-full max-w-[calc(75ch+2rem)] flex-col gap-5 px-4 pb-6 pt-2 text-body-lg">
          {#if detail.isError && !detail.data}
            <StateBlock state="error" message="Could not load this conversation" cause={detail.error} onRetry={() => void detail.refetch()} />
          {:else if !detail.data}
            <StateBlock state="loading" message="Loading the conversation" rows={3} tail={false} />
          {/if}
          {#if conversation?.temporary_until}
            <p class="flex flex-wrap items-center justify-center gap-x-2 text-body-sm text-muted-foreground">
              <span>Temporary chat, deleted {formatDateTime(conversation.temporary_until)}.</span>
              <button type="button" class="link min-h-6 pointer-coarse:min-h-11" disabled={keeping} onclick={keep}>Keep</button>
            </p>
          {/if}
          {#if memoryOff && conversation && !conversation.temporary_until}<p class="text-center text-body-sm text-muted-foreground">{NO_MEMORY}</p>{/if}
          {#each messages as message, i (message.id)}
            <ChatMessage conversation={id!} {message} engines={status.data.engines} last={i === messages.length - 1} locked={!!run || busy || !ready} onBranch={branch} onRetry={retry} {onEdit} speaking={status.data.voice.state} />
          {/each}
          {#if waiting}<p class="text-body-sm text-muted-foreground" role="status">{waiting}</p>{/if}
          {#if run && connection === "reconnecting"}<p class="text-body-sm text-muted-foreground" role="status">Reconnecting…</p>{/if}
        </div>
      </div>
    {/if}
    <div class="relative mx-auto w-full max-w-[calc(75ch+2rem)] shrink-0 px-3 pb-[max(0.5rem,env(safe-area-inset-bottom))] md:px-4">
      {#if !fresh && !atEnd}
        <Button variant="outline" size="icon" class="absolute -top-11 left-1/2 -translate-x-1/2 rounded-full shadow-pop pointer-coarse:h-11 pointer-coarse:w-11" aria-label="Scroll to the latest message" onclick={() => { atEnd = true; toEnd(); }}><ArrowDown class="h-4 w-4" aria-hidden="true" /></Button>
      {/if}
      {#if ready}
        <ChatComposer bind:this={composer} bind:input={field} conversation={id} status={status.data} {selection} onSelect={select} {webSearch} onWebSearch={setWebSearch} {admin} onAdmin={setAdmin} onstop={run ? stop : undefined} {busy} onsend={post} error={failure} ontalk={talk} project={fresh && project ? { name: project.name, onleave: () => void goto(resolve("chat"), { reset: false }) } : null} />
      {:else}
        <div class="mb-4 flex flex-wrap items-center justify-center gap-3 rounded-lg bg-muted px-4 py-3 text-body" role="status">
          <span>{reasonText(status.data.reason)}</span>
          {#if status.data.reason === "no_account"}<a class="link" href={resolve("accounts")}>Open Accounts</a>
          {:else if status.data.reason === "no_engine" || status.data.reason === "no_model"}<a class="link" href={resolve("engines")}>Open Engines</a>
          {:else}<Button variant="outline" size="sm" onclick={() => void status.refetch()}>Retry</Button>{/if}
        </div>
        {#if run}<div class="mb-3 flex justify-center"><Button variant="outline" size="sm" onclick={stop}>Stop the answer</Button></div>{/if}
      {/if}
    </div>
    {#if fresh}<div class="min-h-0 flex-[1.4]"></div>{/if}
  {/if}
  </div>
  {#if talking}<TalkView conversation={id} actions={cards} documents={written} onend={() => void endTalk()} />{/if}
  </div>

  <p class="sr-only" role="status">{announce}</p>
  {#if dragging}
    <div class="pointer-events-none absolute inset-2 grid place-items-center rounded-xl border-2 border-dashed border-primary bg-background/90 text-h3">Drop files to attach them</div>
  {/if}
</div>
{#if panel}
  {#key panel.id}<DocumentPanel open={panel} latestKnown={panelVersion} available={row} />{/key}
{/if}
</div>
<ConfirmDialog bind:open={discarding} title="Delete this chat now?" description="Its messages and files are removed. This cannot be undone." confirmLabel="Delete now" destructive onConfirm={discard} />
{#if id}<FilesSheet conversation={id} {documents} {files} />{/if}
