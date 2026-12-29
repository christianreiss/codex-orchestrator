<script lang="ts">
  /**
   * The chat's writing field: the console's one composer with files (button, paste, drop), the web search switch
   * and the model chip. The draft belongs to its conversation and outlives a reload.
   */
  import FileMark from "./FileMark.svelte";
  import { guessKind } from "#lib/chat/files.ts";
  import { formatBytes } from "#lib/utils/format.ts";
  import Globe from "@lucide/svelte/icons/globe";
  import LoaderCircle from "@lucide/svelte/icons/loader-circle";
  import Paperclip from "@lucide/svelte/icons/paperclip";
  import ServerCog from "@lucide/svelte/icons/server-cog";
  import Telescope from "@lucide/svelte/icons/telescope";
  import X from "@lucide/svelte/icons/x";
  import AudioLines from "@lucide/svelte/icons/audio-lines";
  import Mic from "@lucide/svelte/icons/mic";
  import { onDestroy, tick, untrack } from "svelte";
  import { toast } from "svelte-sonner";
  import { page } from "$app/state";
  import { appendHeard, dictated } from "#lib/chat/voice.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ComposerField from "#lib/components/portal/ComposerField.svelte";
  import { chatApi, fileUrl, type ChatEngine, type ChatStatus, type FileRef, type Mode, type Selection } from "#lib/api/chat.ts";
  import { draftKey, readDraft, writeDraft } from "#lib/chat/drafts.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { cn } from "#lib/utils/cn.ts";
  import ModelChip from "./ModelChip.svelte";
  import { attachments, chatUi, type Attachment } from "./state.svelte.ts";
  import { finishVoice, startVoice, stopVoice, voice } from "./voice.svelte.ts";

  type Props = {
    conversation: string | null;
    status: ChatStatus;
    selection: Selection | null;
    onSelect: (selection: Selection) => void;
    webSearch: boolean;
    onWebSearch: (on: boolean) => void;
    /** Whether this chat may administer the fleet. */
    admin: boolean;
    onAdmin: (on: boolean) => void;
    /** An answer is running: Stop stands where Send was. */
    onstop?: () => void;
    busy: boolean;
    /** Resolves true once the server has the message; the draft goes then. */
    onsend: (text: string, files: FileRef[], mode: Mode) => Promise<boolean>;
    error?: string | null;
    input?: HTMLTextAreaElement | null;
    /** The project a new chat will belong to; `onleave` takes it out again. */
    project?: { name: string; onleave: () => void } | null;
    /** Starts a conversation by voice; called in the click. */
    ontalk?: () => void;
  };
  let { conversation, status, selection, onSelect, webSearch, onWebSearch, admin, onAdmin, onstop, busy, onsend, error = null, input = $bindable(null), project = null, ontalk }: Props = $props();

  const key = $derived(conversation ?? "new");
  const stored = $derived(draftKey($authStore.user?.id ?? "", conversation));
  let text = $state("");
  $effect.pre(() => { const from = stored; untrack(() => { text = readDraft(from); }); });
  function write(next: string) { text = next; writeDraft(stored, next); }

  const items = $derived(attachments[key] ?? []);
  let problem = $state("");
  /** For the next message only. */
  let research = $state(false);
  const engine = $derived<ChatEngine | undefined>(status.engines.find((e) => e.engine === selection?.engine));
  const isAudio = (item: Attachment) => item.type.startsWith("audio/") || /\.(ogg|oga|opus|mp3|m4a|wav|flac|weba)$/i.test(item.name);
  /** Seconds since it was drawn: a recording can take two minutes, and a number that moves is not stuck. */
  function elapsed(node: HTMLElement) {
    const from = Date.now();
    const show = () => { const s = Math.floor((Date.now() - from) / 1000); node.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
    show();
    const timer = setInterval(show, 1000);
    return () => clearInterval(timer);
  }
  const uploading = $derived(items.some((i) => i.state === "uploading"));
  const canSend = $derived(!onstop && !busy && !uploading && !!selection && items.every((i) => i.state === "ready") && text.trim().length > 0 && text.length <= status.limits.text_chars);

  const change = (at: string, id: string, update: Partial<Attachment>) => { attachments[at] = (attachments[at] ?? []).map((i) => (i.key === id ? { ...i, ...update } : i)); };
  async function upload(at: string, item: Attachment) {
    change(at, item.key, { state: "uploading", error: undefined });
    try {
      const file = await chatApi.upload(item.source!);
      // Removed while it uploaded: the server's copy goes too.
      if (!attachments[at]?.some((i) => i.key === item.key)) await chatApi.discardFile(file.id).catch(() => {});
      else change(at, item.key, { state: "ready", file, source: undefined });
    } catch (cause) {
      change(at, item.key, { state: "failed", error: cause instanceof Error ? cause.message : "Upload failed" });
    }
  }
  export function add(files: File[]) {
    if (!files.length) return;
    const at = key;
    const free = status.limits.files - items.length;
    // Only size and count are judged here: what a file is, the server reads from its bytes.
    const big = files.find((f) => !f.size || f.size > status.limits.file_bytes);
    problem = big ? (big.size ? `${big.name}: a file may be up to ${Math.floor(status.limits.file_bytes / 1024 / 1024)} MB.` : `${big.name} is empty.`)
      : files.length > free ? `Up to ${status.limits.files} files a message.` : "";
    const next = files.filter((f) => f.size && f.size <= status.limits.file_bytes).slice(0, Math.max(free, 0))
      .map((source): Attachment => ({ key: crypto.randomUUID(), name: source.name || "Pasted image", type: source.type, size: source.size, state: "uploading", source }));
    if (!next.length) return;
    attachments[at] = [...(attachments[at] ?? []), ...next];
    for (const item of next) void upload(at, item);
  }
  function remove(item: Attachment) {
    attachments[key] = items.filter((i) => i.key !== item.key);
    problem = "";
    if (item.file) void chatApi.discardFile(item.file.id).catch(() => {});
    input?.focus();
  }

  // --- speaking -----------------------------------------------------------
  const speaking = $derived(status.voice.state !== "off" && status.voice.state !== "unreachable");
  /** A first use: the models are not there yet. */
  function setUp() {
    if (status.voice.state === "ready") return false;
    chatUi.voiceSetup = true;
    return true;
  }
  const dictating = $derived(voice.run?.mode === "dictate");
  let provisional = $state<{ from: number; to: number } | null>(null);
  /** The draft around the cursor as it was, and what was heard for good. */
  let spot = { before: "", after: "", final: "" };
  function dictate() {
    if (dictating) return finishVoice();
    if (setUp()) return;
    const from = input?.selectionStart ?? text.length;
    spot = { before: text.slice(0, from), after: text.slice(input?.selectionEnd ?? from), final: "" };
    const at = stored;
    startVoice({
      mode: "dictate", path: page.url.pathname, start: () => ({ type: "start", mode: "dictate" }),
      words: (heard, final) => {
        if (at !== stored) return;
        if (final) spot.final = appendHeard(spot.final, heard);
        const next = dictated(spot.before, spot.after, spot.final, final ? "" : heard.trim());
        write(next.text.slice(0, status.limits.text_chars));
        provisional = !final && next.to > next.from ? { from: next.from, to: next.to } : null;
        void tick().then(() => input?.setSelectionRange(next.to, next.to));
      },
      ended: (problem) => { if (problem) toast.error(problem); },
    });
    input?.focus();
  }
  $effect(() => { if (!dictating) provisional = null; });
  // Another draft is not the one that is dictated into.
  $effect.pre(() => { void stored; return () => untrack(() => { if (voice.run?.mode === "dictate") stopVoice(); }); });
  onDestroy(() => { if (voice.run?.mode === "dictate") stopVoice(); });
  /** Before the field hears them: the stroke that ends dictation must not also send. */
  function keys(event: KeyboardEvent) {
    if (!dictating || !(event.key === "Escape" || (event.key === "Enter" && event.target === input))) return;
    event.preventDefault();
    event.stopPropagation();
    finishVoice();
  }

  async function send() {
    const at = key;
    const from = stored;
    const sent = text;
    const files = items.map((i) => i.file!);
    problem = "";
    if (!(await onsend(sent, files, research && engine?.web_search ? "research" : "chat"))) return;
    research = false;
    attachments[at] = [];
    // What was typed while it was on its way stays.
    if (readDraft(from) === sent) { writeDraft(from, ""); if (from === stored) text = ""; }
  }

  let picker = $state<HTMLInputElement>();
  function paste(event: ClipboardEvent) {
    const files = Array.from(event.clipboardData?.files ?? []);
    if (!files.length) return;
    event.preventDefault();
    add(files);
  }
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -- Enter and Escape end dictation from anywhere in the composer -->
<div onpaste={paste} onkeydowncapture={keys}>
  <ComposerField id="chat-message" label="Message" formLabel="Write a message" bind:input value={text} oninput={write} onsend={() => void send()} canSend={canSend && !dictating} {busy} {onstop}
    readonly={dictating} {provisional} idle={ontalk && speaking && selection && !busy && !dictating && !text && !items.length ? talkButton : undefined}
    placeholder={research && engine?.web_search ? "Takes several minutes and ends with a report and its sources." : "Ask anything"} maxlength={status.limits.text_chars} quiet>
    {#snippet context()}
      {#if project}
        <p class="flex min-w-0 items-center gap-1 px-2 pt-1 text-body-sm text-muted-foreground">
          <span class="min-w-0 truncate">In project <span class="font-medium text-foreground">{project.name}</span></span>
          <Button type="button" variant="ghost" size="icon-sm" class="h-7 w-7 shrink-0 pointer-coarse:h-11 pointer-coarse:w-11" aria-label="Leave the project" onclick={project.onleave}><X class="h-4 w-4" aria-hidden="true" /></Button>
        </p>
      {/if}
      {#if items.length}
        <ul class="flex max-h-32 flex-wrap gap-1.5 overflow-y-auto px-1 pb-1 pt-1" aria-label="Attached files">
          {#each items as item (item.key)}
            <li class="flex min-w-0 max-w-full flex-wrap items-center gap-2 rounded-lg bg-muted py-1 pl-2 pr-1 text-body-sm">
              {#if item.state === "uploading"}<LoaderCircle class="h-4 w-4 shrink-0 animate-spin text-muted-foreground motion-reduce:animate-none" aria-hidden="true" />{:else if item.file?.media_type.startsWith("image/")}<img src={fileUrl(item.file.id)} alt="" class="h-6 w-6 shrink-0 rounded object-cover" />{:else}<span class="shrink-0 text-muted-foreground"><FileMark kind={item.file?.kind ?? guessKind(item.name, item.type)} /></span>{/if}
              <span class="min-w-0 max-w-48 truncate">{item.name}</span>
              <span class="shrink-0 text-caption text-muted-foreground">{formatBytes(item.file?.size_bytes ?? item.size)}</span>
              {#if item.state === "uploading" && isAudio(item)}<span class="shrink-0 text-caption text-muted-foreground">Writing down the words, up to 2 minutes <span class="tabular-nums" aria-hidden="true" {@attach elapsed}></span></span>
              {:else if item.state === "uploading"}<span class="sr-only">uploading</span>{/if}
              {#if item.state === "failed"}<span class="text-destructive">{item.error}</span>{#if item.source}<button type="button" class="link" onclick={() => void upload(key, item)}>Retry</button>{/if}{/if}
              <Button type="button" variant="ghost" size="icon-sm" class="h-7 w-7 pointer-coarse:h-11 pointer-coarse:w-11" aria-label={`Remove ${item.name}`} onclick={() => remove(item)}><X class="h-4 w-4" aria-hidden="true" /></Button>
            </li>
          {/each}
        </ul>
      {/if}
    {/snippet}
    {#snippet tools()}
      <Button type="button" variant="ghost" size="icon" class="rounded-full pointer-coarse:h-11 pointer-coarse:w-11" aria-label="Attach files" title="Attach files" onclick={() => picker?.click()}><Paperclip class="h-4 w-4" aria-hidden="true" /></Button>
      <input bind:this={picker} type="file" multiple class="hidden" data-testid="chat-files" onchange={(event) => { add(Array.from(event.currentTarget.files ?? [])); event.currentTarget.value = ""; }} />
      {#if engine?.web_search}
        <button type="button" aria-pressed={webSearch || research} aria-label="Web search" title={research ? "Research searches the web" : webSearch ? "Web search is on" : "Web search is off"} aria-disabled={research || undefined} onclick={() => { if (!research) onWebSearch(!webSearch); }}
          class={cn("inline-flex min-h-8 min-w-8 items-center justify-center gap-1.5 rounded-full px-2.5 text-body-sm font-medium outline-hidden transition-colors duration-operator focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11 pointer-coarse:min-w-11", webSearch || research ? "bg-accent text-accent-foreground" : "text-muted-foreground hover:bg-secondary hover:text-foreground")}>
          <Globe class="h-4 w-4 shrink-0" aria-hidden="true" /><span class="max-sm:hidden">Search</span>
        </button>
        <button type="button" aria-pressed={research} aria-label="Research" title="Research: several searches and a report" onclick={() => { research = !research; input?.focus(); }}
          class={cn("inline-flex min-h-8 min-w-8 items-center justify-center gap-1.5 rounded-full px-2.5 text-body-sm font-medium outline-hidden transition-colors duration-operator focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11 pointer-coarse:min-w-11", research ? "bg-accent text-accent-foreground" : "text-muted-foreground hover:bg-secondary hover:text-foreground")}>
          <Telescope class="h-4 w-4 shrink-0" aria-hidden="true" /><span class="max-sm:hidden">Research</span>
        </button>
      {/if}
      {#if status.fleet_admin}
        <button type="button" aria-pressed={admin} aria-label="Fleet admin" title={admin ? "Fleet admin is on: this chat reads and changes the fleet. Every change waits for your click." : "Fleet admin is off"} onclick={() => { onAdmin(!admin); input?.focus(); }}
          class={cn("inline-flex min-h-8 min-w-8 items-center justify-center gap-1.5 rounded-full px-2.5 text-body-sm font-medium outline-hidden transition-colors duration-operator focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11 pointer-coarse:min-w-11", admin ? "bg-accent text-accent-foreground" : "text-muted-foreground hover:bg-secondary hover:text-foreground")}>
          <ServerCog class="h-4 w-4 shrink-0" aria-hidden="true" /><span class="max-sm:hidden">Fleet admin</span>
        </button>
      {/if}
      <!-- Beside the microphone the model's name is cut short before anything goes to a second line. -->
      <div class={speaking ? "flex min-w-24 flex-1 basis-24" : "contents"}><ModelChip engines={status.engines} {selection} {onSelect} /></div>
      {#if speaking}
        <Button type="button" variant="ghost" size="icon" class={cn("shrink-0 rounded-full pointer-coarse:h-11 pointer-coarse:w-11", dictating && "bg-accent text-accent-foreground")} aria-label={dictating ? "Stop dictation" : "Dictate"} title={dictating ? "Stop dictation" : "Dictate"} aria-pressed={dictating} disabled={voice.run?.finishing && dictating} onclick={dictate}><Mic class="h-4 w-4" aria-hidden="true" /></Button>
      {/if}
    {/snippet}
    {#snippet below()}
      {@const said = problem || error || (text.length > status.limits.text_chars ? "The message is too long." : "")}
      {#if said}<p class="px-3 text-body-sm text-destructive" role="alert">{said}</p>{/if}
      <p class={["px-3 text-body-sm text-muted-foreground", !dictating && "sr-only"]} role="status">{!dictating ? "" : voice.run?.finishing ? "Writing down the last words…" : voice.run?.phase === "connecting" ? "Starting the microphone…" : "Listening. Enter or Escape stops."}</p>
    {/snippet}
  </ComposerField>
</div>

{#snippet talkButton()}
  <Button type="button" size="icon" class="rounded-full pointer-coarse:min-h-11 pointer-coarse:min-w-11" aria-label="Talk" title="Talk" onclick={() => { if (!setUp()) ontalk?.(); }}><AudioLines class="h-4 w-4" aria-hidden="true" /></Button>
{/snippet}
