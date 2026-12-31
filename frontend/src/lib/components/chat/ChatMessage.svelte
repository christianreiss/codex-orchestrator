<script lang="ts">
  /** One message: the question as a tinted bubble at the right, the answer as text at the left with what it did. */
  import ChevronLeft from "@lucide/svelte/icons/chevron-left";
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  import Check from "@lucide/svelte/icons/check";
  import Copy from "@lucide/svelte/icons/copy";
  import Download from "@lucide/svelte/icons/download";
  import FileMark from "./FileMark.svelte";
  import Info from "@lucide/svelte/icons/info";
  import Pencil from "@lucide/svelte/icons/pencil";
  import RotateCw from "@lucide/svelte/icons/rotate-cw";
  import Square from "@lucide/svelte/icons/square";
  import Volume2 from "@lucide/svelte/icons/volume-2";
  import { page } from "$app/state";
  import { voicePrefs } from "#lib/chat/voice-prefs.ts";
  import { startVoice, stopVoice, voice } from "./voice.svelte.ts";
  import { toast } from "svelte-sonner";
  import { IconAction } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.ts";
  import * as Popover from "#lib/components/ui/popover/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { fileUrl, zipUrl, type ChatEngine, type Voice, type Message, type SearchResult, type Selection } from "#lib/api/chat.ts";
  import { branchOf } from "#lib/chat/branch.ts";
  import { modelOf } from "#lib/chat/selection.ts";
  import { engineLabel } from "#lib/constants/engines.ts";
  import { copyTextToClipboard } from "#lib/utils/copy-text.ts";
  import { formatBytes, formatDateTime } from "#lib/utils/format.ts";
  import { cn } from "#lib/utils/cn.ts";
  import ActionCard from "./ActionCard.svelte";
  import Activity from "./Activity.svelte";
  import AgentMessage from "./AgentMessage.svelte";
  import ChatMarkdown from "./ChatMarkdown.svelte";
  import CodeRuns from "./CodeRuns.svelte";
  import DocumentCard from "./DocumentCard.svelte";
  import FileCards from "./FileCards.svelte";
  import Research from "./Research.svelte";
  import SourceList from "./SourceList.svelte";
  import { ending } from "./text.ts";
  import { groupParts } from "#lib/chat/parts.ts";
  import { chatUi } from "./state.svelte.ts";

  type Props = {
    conversation: string;
    message: Message;
    engines: ChatEngine[];
    last: boolean;
    /** While an answer runs or the composer is away, nothing here starts another. */
    locked: boolean;
    onBranch: (messageId: string) => void;
    onRetry: (message: Message, selection?: Selection) => void;
    onEdit: (message: Message, text: string) => Promise<boolean>;
    speaking?: Voice["state"];
  };
  let { conversation, message, engines, last, locked, onBranch, onRetry, onEdit, speaking = "off" }: Props = $props();

  const user = $derived(message.role === "user");
  const running = $derived(message.status === "running");
  const text = $derived(message.parts.filter((p) => p.type === "text").map((p) => p.text).join("\n\n"));
  const groups = $derived(groupParts(message.parts));
  const made = $derived(message.parts.filter((p) => p.type === "file").length);
  const branch = $derived(branchOf(message));
  const ended = $derived(message.role === "assistant" ? ending(message) : null);
  const sources = $derived.by(() => {
    const seen = new Map<string, SearchResult>();
    for (const part of message.parts) if (part.type === "search") for (const r of part.results) if (!seen.has(r.url)) seen.set(r.url, r);
    return [...seen.values()];
  });
  let allSources = $state(false);
  const model = $derived(modelOf(engines, message.selection)?.model.label ?? message.selection?.model);
  const others = $derived(engines.filter((e) => e.available).flatMap((e) => e.models.map((m) => ({ engine: e.engine, model: m }))));

  const reading = $derived(voice.run?.mode === "read" && voice.run.message === message.id);
  function read() {
    if (reading) return stopVoice();
    if (speaking !== "ready") { chatUi.voiceSetup = true; return; }
    const at = conversation, of = message.id;
    startVoice({
      mode: "read", path: page.url.pathname, message: of,
      start: () => ({ type: "start", mode: "read", conversation_id: at, message_id: of, ...voicePrefs() }),
      ended: (problem) => { if (problem) toast.error(problem); },
    });
  }

  let copied = $state(false);
  async function copy() {
    if (!(await copyTextToClipboard(text))) { toast.error("Copy failed"); return; }
    copied = true;
    setTimeout(() => (copied = false), 2000);
  }

  let editing = $state(false);
  let draft = $state("");
  let saving = $state(false);
  function edit() {
    draft = text;
    editing = true;
  }
  async function save(event: Event) {
    event.preventDefault();
    if (!draft.trim() || saving || locked) return;
    saving = true;
    if (await onEdit(message, draft)) editing = false;
    saving = false;
  }
  const count = (n: number | null) => (n === null ? "—" : n.toLocaleString("en"));
  const actions = $derived(cn("flex min-h-9 flex-wrap items-center gap-0.5 text-muted-foreground", !last && "opacity-0 transition-opacity duration-operator group-focus-within:opacity-100 group-hover:opacity-100 has-[[data-state=open]]:opacity-100 pointer-coarse:opacity-100"));
</script>

{#snippet branches()}
  {#if branch}
    <span class="flex items-center">
      <IconAction label="Previous version" size="sm" disabled={!branch.previous || locked} onclick={() => onBranch(branch.previous!)}><ChevronLeft aria-hidden="true" /></IconAction>
      <span class="px-0.5 text-caption tabular-nums">{branch.position} / {branch.total}</span>
      <IconAction label="Next version" size="sm" disabled={!branch.next || locked} onclick={() => onBranch(branch.next!)}><ChevronRight aria-hidden="true" /></IconAction>
    </span>
  {/if}
{/snippet}

<article class="group min-w-0" aria-label={user ? "You" : message.role === "agent" ? `Message from ${message.from?.name ?? "an agent"}` : "Answer"} data-message={message.id}>
  {#if message.role === "agent"}
    <AgentMessage {message} />
    {#if branch}<div class={cn(actions, "mt-1")}>{@render branches()}</div>{/if}
  {:else if user}
    {#if message.files.length}
      <ul class="mb-1.5 flex flex-wrap justify-end gap-2" aria-label="Files">
        {#each message.files as file (file.id)}
          <li class="min-w-0 max-w-full">
            <button type="button" onclick={() => (chatUi.preview = file)} class="flex min-h-11 min-w-0 max-w-full items-center gap-2 overflow-hidden rounded-lg border text-left outline-hidden transition-colors hover:bg-secondary focus-visible:ring-2 focus-visible:ring-ring">
              {#if file.kind === "image"}<img src={fileUrl(file.id)} alt={file.name} class="h-24 w-32 object-cover" />{:else}<span class="ml-3 text-muted-foreground"><FileMark kind={file.kind} /></span><span class="min-w-0 truncate text-body-sm">{file.name}</span><span class="shrink-0 pr-3 text-caption text-muted-foreground">{formatBytes(file.size_bytes)}</span>{/if}
            </button>
          </li>
        {/each}
      </ul>
    {/if}
    {#if editing}
      <form onsubmit={save} class="space-y-2" novalidate>
        <Textarea {@attach (node: HTMLElement) => node.focus()} bind:value={draft} aria-label="Edit your message" rows={3} class="[field-sizing:content] max-h-72 text-body-lg" onkeydown={(event: KeyboardEvent) => { if (event.key === "Escape") { event.stopPropagation(); editing = false; } else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) void save(event); }} />
        <div class="flex justify-end gap-2">
          <Button type="button" variant="ghost" onclick={() => (editing = false)}>Cancel</Button>
          <Button type="submit" variant="outline" disabled={saving || locked || !draft.trim()}>Send</Button>
        </div>
      </form>
    {:else}
      <div class="flex justify-end">
        <div class="min-w-0 max-w-[85%] whitespace-pre-wrap rounded-[18px] bg-accent px-4 py-2.5 text-body-lg [overflow-wrap:anywhere]">{text}</div><!-- slop-ok: the message bubble radius of VIS-3 -->
      </div>
      <div class={cn(actions, "justify-end")}>
        {@render branches()}
        <IconAction label={copied ? "Copied" : "Copy"} size="sm" onclick={copy}>{#if copied}<Check aria-hidden="true" />{:else}<Copy aria-hidden="true" />{/if}</IconAction>
        <IconAction label="Edit" size="sm" disabled={locked} onclick={edit}><Pencil aria-hidden="true" /></IconAction>
      </div>
    {/if}
  {:else}
    <div class="min-w-0 text-body-lg">
      {#each groups as group (group.at)}
        {@const live = running && group.at + group.length === message.parts.length}
        {#if group.type === "codes"}
          <CodeRuns runs={group.parts} />
        {:else if group.type === "files"}
          <FileCards files={group.files} />
        {:else}
          {@const part = group.part}
          {#if part.type === "research"}
            <Research research={part} {running} />
          {:else if part.type === "text"}
            <ChatMarkdown text={part.text} streaming={live} />
          {:else if part.type === "thinking"}
            <Activity label={live ? "Thinking" : "Thought about it"} {live} line={part.text.trimEnd().split("\n").at(-1) ?? ""}>
              <p class="whitespace-pre-wrap text-body-sm text-muted-foreground [overflow-wrap:anywhere]">{part.text}</p>
            </Activity>
          {:else if part.type === "search"}
            <Activity label={`Searched the web for “${part.query}”`}>
              {#if part.results.length}<SourceList results={part.results} />{:else}<p class="text-body-sm text-muted-foreground">Nothing found.</p>{/if}
            </Activity>
          {:else if part.type === "action"}
            <ActionCard action={part.action} />
          {:else if part.type === "document"}
            <DocumentCard {conversation} document={part.document} />
          {:else if part.type === "tool"}
            <Activity label={part.state === "failed" ? `${part.label}: failed` : part.label} live={running && part.state === "running"} failed={part.state === "failed"} />
          {/if}
        {/if}
      {/each}
      {#if running && !message.parts.length}<Activity label="Working" live />{/if}
    </div>
    {#if made > 1 && !running}
      <p class="mt-1"><a class="link inline-flex min-h-7 items-center gap-1.5 text-body-sm pointer-coarse:min-h-11" href={zipUrl(conversation, message.id)} download><Download class="h-4 w-4" aria-hidden="true" />Download all</a></p>
    {/if}
    {#if sources.length && !running}
      <div class="mt-3">
        <h2 class="mb-1 text-caption text-muted-foreground">Sources</h2>
        <SourceList results={allSources ? sources : sources.slice(0, 4)} />
        {#if sources.length > 4}<button type="button" class="link mt-1 min-h-6 text-body-sm pointer-coarse:min-h-11" aria-expanded={allSources} onclick={() => (allSources = !allSources)}>{allSources ? "Show fewer" : `Show all ${sources.length}`}</button>{/if}
      </div>
    {/if}
    {#if ended}
      <div class="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-body-sm">
        <p class={message.status === "failed" ? "text-destructive" : "text-muted-foreground"}>{ended}</p>
        {#if last}<Button variant="outline" size="sm" disabled={locked} onclick={() => onRetry(message)}>Try again</Button>{/if}
      </div>
    {/if}
    {#if !running}
      <div class={cn(actions, "-ml-2 mt-1", reading && "opacity-100")}>
        {@render branches()}
        {#if text}<IconAction label={copied ? "Copied" : "Copy"} size="sm" onclick={copy}>{#if copied}<Check aria-hidden="true" />{:else}<Copy aria-hidden="true" />{/if}</IconAction>{/if}
        {#if text && message.status === "complete" && speaking !== "off" && speaking !== "unreachable"}
          <IconAction label={reading ? "Stop reading" : "Read aloud"} size="sm" onclick={read}>{#if reading}<Square class="fill-current" aria-hidden="true" />{:else}<Volume2 aria-hidden="true" />{/if}</IconAction>
        {/if}
        <DropdownMenu.Root>
          <DropdownMenu.Trigger disabled={locked} class="grid h-8 w-8 place-items-center rounded-md outline-hidden transition-colors hover:bg-secondary hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 pointer-coarse:h-11 pointer-coarse:w-11" aria-label="Retry" title="Retry"><RotateCw class="h-4 w-4" aria-hidden="true" /></DropdownMenu.Trigger>
          <DropdownMenu.Content align="start" class="max-h-80 w-64">
            <DropdownMenu.Item onSelect={() => onRetry(message)}>Retry</DropdownMenu.Item>
            {#if others.length > 1}
              <DropdownMenu.Separator />
              <DropdownMenu.Group aria-label="Retry with">
                <DropdownMenu.Label>Retry with</DropdownMenu.Label>
                {#each others as other (`${other.engine}:${other.model.id}`)}
                  <DropdownMenu.Item onSelect={() => onRetry(message, { engine: other.engine, model: other.model.id, effort: other.model.default_effort })}>{engines.length > 1 ? `${engineLabel(other.engine)} · ` : ""}{other.model.label}</DropdownMenu.Item>
                {/each}
              </DropdownMenu.Group>
            {/if}
          </DropdownMenu.Content>
        </DropdownMenu.Root>
        <Popover.Root>
          <Popover.Trigger class="grid h-8 w-8 place-items-center rounded-md outline-hidden transition-colors hover:bg-secondary hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:h-11 pointer-coarse:w-11" aria-label="Details" title="Details"><Info class="h-4 w-4" aria-hidden="true" /></Popover.Trigger>
          <Popover.Content side="top" align="start" class="w-64 p-3 text-body-sm" aria-label="Details">
            <dl class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
              {#if message.selection}
                <dt class="text-muted-foreground">Engine</dt><dd>{engineLabel(message.selection.engine)}</dd>
                <dt class="text-muted-foreground">Model</dt><dd class="break-words">{model}</dd>
                {#if message.selection.effort}<dt class="text-muted-foreground">Effort</dt><dd>{message.selection.effort}</dd>{/if}
              {/if}
              {#if message.source}<dt class="text-muted-foreground">Paid by</dt><dd>{message.source === "credit" ? "API credit" : "Subscription"}</dd>{/if}
              <dt class="text-muted-foreground">Time</dt><dd>{formatDateTime(message.created_at)}</dd>
              <dt class="text-muted-foreground">Tokens in</dt><dd class="tabular-nums">{count(message.usage?.input_tokens ?? null)}</dd>
              <dt class="text-muted-foreground">Tokens out</dt><dd class="tabular-nums">{count(message.usage?.output_tokens ?? null)}</dd>
              <dt class="text-muted-foreground">From cache</dt><dd class="tabular-nums">{count(message.usage?.cache_read_tokens ?? null)}</dd>
            </dl>
          </Popover.Content>
        </Popover.Root>
      </div>
    {/if}
  {/if}
</article>
