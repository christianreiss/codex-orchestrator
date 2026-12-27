<script lang="ts">
  /** One memory: its text first, then its details and history. Editing turns the same sheet into the form. */
  import { tick } from "svelte";
  import { createQuery } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import Copy from "@lucide/svelte/icons/copy";
  import Ellipsis from "@lucide/svelte/icons/ellipsis";
  import TextCursorInput from "@lucide/svelte/icons/text-cursor-input";
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import { memoriesApi, memoriesKeys, type MemoryGraphNode, type MemoryRecord, type MemoryScope } from "#lib/api/memories.ts";
  import RenderedMarkdown from "#lib/components/authoring/RenderedMarkdown.svelte";
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import { SegmentedControl, StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { ReadonlyCodeBlock } from "#lib/components/ui/code-block/index.ts";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { copyTextToClipboard } from "#lib/utils/clipboard.ts";
  import { memoryKey } from "./atlas-types";
  import MemoryAppendDialog from "./MemoryAppendDialog.svelte";
  import MemoryDetails from "./MemoryDetails.svelte";
  import MemoryForm from "./MemoryForm.svelte";
  import MemoryHistory from "./MemoryHistory.svelte";
  import MemoryReach from "./MemoryReach.svelte";

  type Props = { node: MemoryGraphNode | null; onClose: () => void; onDelete: (memory: MemoryRecord) => void };
  let { node, onClose, onDelete }: Props = $props();

  type View = "text" | "details" | "history";
  let view = $state<View>("text");
  let editing = $state(false);
  let appending = $state(false);
  let form = $state<{ mayClose: () => Promise<boolean> }>();

  const selection = $derived(
    node?.kind === "memory" && node.scope && typeof node.record_id === "number"
      ? { nodeId: node.node_id ?? node.id, scope: node.scope as MemoryScope, recordId: node.record_id }
      : null,
  );
  const detail = createQuery(() => ({
    queryKey: selection ? memoriesKeys.detail(selection.scope, selection.recordId) : (["memories", "detail", "none"] as const),
    queryFn: () => memoriesApi.detail(selection!.scope, selection!.recordId),
    enabled: !!selection,
  }));
  const memory = $derived(detail.data?.memory ?? null);
  const title = $derived(memory?.title || node?.title);
  const summary = $derived(memory?.summary || node?.summary);

  /** The sheet already has the title; a text that starts with it does not say it twice. */
  const text = $derived.by(() => {
    const [first = "", ...rest] = (memory?.content ?? "").trimStart().split("\n");
    return title && first.replace(/^#\s+/, "").trim().toLowerCase() === title.trim().toLowerCase() && first.startsWith("# ") ? rest.join("\n") : (memory?.content ?? "");
  });
  /** A memory that holds JSON is shown as such; as Markdown its lines would run together. */
  const json = $derived.by(() => {
    if (!/^\s*[[{]/.test(text)) return null;
    try { return JSON.stringify(JSON.parse(text), null, 2); } catch { return null; }
  });

  // By name: every change to any memory brings a new list, and with it a new node for this one.
  const openKey = $derived(selection ? `${selection.scope}:${selection.recordId}` : null);
  $effect(() => {
    void openKey;
    view = "text";
    editing = false;
  });

  /** Escape, the overlay and the close button; a draft is asked about once, by its form. */
  async function close() {
    if (editing && form && !(await form.mayClose())) return;
    editing = false;
    await tick();
    onClose();
  }
  async function copyText() {
    if (memory && (await copyTextToClipboard(memory.content))) toast.success("Text copied");
    else toast.error("Could not copy the text");
  }
</script>

<Sheet.Root bind:open={() => !!node, (next) => { if (!next) void close(); }}>
  <Sheet.Content side="right" class="flex w-full flex-col sm:max-w-2xl">
    <Sheet.Header>
      <Sheet.Title class={["[overflow-wrap:anywhere]", !title && "font-mono"]}>{title || memory?.id || (node ? memoryKey(node) : "Memory")}</Sheet.Title>
      <Sheet.Description class={summary && !editing ? undefined : "sr-only"}>{summary || "A memory of the agents"}</Sheet.Description>
      {#if node}
        <div class="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 pt-1 text-body-sm text-muted-foreground">
          <MemoryReach memory={memory ?? node} />
          {#if memory?.updated_at}<span class="inline-flex items-center gap-1.5">{#if memory.engine}<EngineMark engine={memory.engine} labelled class="h-3.5 w-3.5" />{/if}<span>Changed <Timestamp value={memory.updated_at} /></span></span>{/if}
        </div>
      {/if}
    </Sheet.Header>

    {#if memory && detail.isError}
      <StateBlock state="stale" cause={detail.error} message="Could not refresh this memory" onRetry={() => void detail.refetch()} />
    {/if}
    {#if detail.isLoading}
      <StateBlock state="loading" message="Loading the memory" rows={5} />
    {:else if !memory && detail.isError}
      <StateBlock state="error" cause={detail.error} message={`Could not load this memory: ${detail.error.message}`} onRetry={() => void detail.refetch()} />
    {:else if memory && editing}
      <MemoryForm bind:this={form} {memory} onSaved={() => (editing = false)} onCancel={() => (editing = false)} />
    {:else if memory}
      <div class="flex flex-wrap items-center gap-2">
        <SegmentedControl label="Show" options={[{ value: "text", label: "Text" }, { value: "details", label: "Details" }, { value: "history", label: "History" }]} value={view} onChange={(next) => (view = next)} />
        <div class="ml-auto flex items-center gap-1">
          {#if memory.capabilities.update}<Button size="sm" variant="outline" onclick={() => (editing = true)}>Edit</Button>{/if}
          <DropdownMenu.Root>
            <DropdownMenu.Trigger>
              {#snippet child({ props })}<Button {...props} variant="ghost" size="icon" class="h-8 w-8 text-muted-foreground" aria-label="More for this memory"><Ellipsis class="h-4 w-4" /></Button>{/snippet}
            </DropdownMenu.Trigger>
            <DropdownMenu.Content align="end">
              <DropdownMenu.Item onclick={() => void copyText()}><Copy /> Copy text</DropdownMenu.Item>
              {#if memory.capabilities.append}<DropdownMenu.Item onclick={() => (appending = true)}><TextCursorInput /> Add to the end…</DropdownMenu.Item>{/if}
              {#if memory.capabilities.delete}
                <DropdownMenu.Separator />
                <DropdownMenu.Item class="text-destructive [&>svg:first-child]:text-destructive" onclick={() => onDelete(memory)}><Trash2 /> Delete memory…</DropdownMenu.Item>
              {/if}
            </DropdownMenu.Content>
          </DropdownMenu.Root>
        </div>
      </div>
      <div class="min-w-0">
        {#if view === "details"}<MemoryDetails {memory} />
        {:else if view === "history"}<MemoryHistory {memory} />
        {:else if json}<ReadonlyCodeBlock value={json} wrap copyable={false} rows={1} />
        {:else}<RenderedMarkdown source={text} ariaLabel="Text of the memory" />{/if}
      </div>
    {/if}
  </Sheet.Content>
</Sheet.Root>

<MemoryAppendDialog bind:open={appending} {memory} />
