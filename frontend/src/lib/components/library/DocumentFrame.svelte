<script lang="ts" module>
  /** How the last document was edited; the next one opens the same way. */
  let lastView: TextView = "write";
</script>

<script lang="ts">
  /**
   * One Library document, open: its text, its details beside it, Save on top and deleting last in the menu.
   * A deleted one is only read until it is restored; one that comes from somewhere else (`origin`) always.
   */
  import { untrack, type Snippet } from "svelte";
  import Ellipsis from "@lucide/svelte/icons/ellipsis";
  import Lock from "@lucide/svelte/icons/lock";
  import PanelRight from "@lucide/svelte/icons/panel-right";
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import { readOnlyReason } from "#lib/auth/capabilities.ts";
  import { IconAction, Notice, ReadOnly, StateBlock } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { relativeTime } from "#lib/utils/format.ts";
  import DocumentText, { type TextView } from "./DocumentText.svelte";
  import EditorFrame from "./EditorFrame.svelte";
  import Conflict from "./Conflict.svelte";
  import { isStaleSave } from "./arrival";
  import type { DraftState } from "./document-draft.svelte";
  import { isBlank } from "./frontmatter";
  import { deleteConsequence } from "./library-types";

  type Props = {
    singular: string;
    doc: DraftState;
    query: { isError: boolean; error: Error | null; refetch: () => unknown };
    save: { isPending: boolean; isSuccess: boolean; error: Error | null; mutate: () => void; reset: () => void };
    title: string;
    text: string;
    textId: string;
    textLabel: string;
    placeholder?: string;
    head?: string;
    deletedAt?: string | null;
    /** Why nobody can change it here ("Built in"). */
    origin?: Snippet;
    onRestore: () => void;
    restoring: boolean;
    onDelete: () => void;
    deleting: boolean;
    /** Tools for the text, shown while it can be edited. */
    tools?: Snippet;
    /** Entries above Delete in the More menu. */
    menu?: Snippet;
    details: Snippet<[{ editable: boolean }]>;
  };
  let { singular, doc, query, save, title, text = $bindable(), textId, textLabel, placeholder, head, deletedAt = null, origin, onRestore, restoring, onDelete, deleting, tools: textTools, menu, details }: Props = $props();

  let sideOpen = $state(false);
  let deleteOpen = $state(false);
  const canManage = $derived($authStore.can("content.manage"));
  /** It could be edited here by somebody with the permission. */
  const open = $derived(!origin && !deletedAt);
  const editable = $derived(open && canManage);
  // Who cannot change the text came to read it; where there is none yet, it is to be written.
  let view = $state<TextView>(untrack(() => (!editable ? "read" : isBlank(text) ? "write" : lastView)));
  $effect(() => { if (editable) lastView = view; });
  // A save that was refused for this has said its part once both versions stand here, or are the same.
  $effect(() => { if (doc.theirs || (isStaleSave(save.error) && !doc.dirty)) untrack(() => save.reset()); });
</script>

<EditorFrame {title} dirty={doc.dirty} pending={save.isPending} saved={save.isSuccess} error={save.error} onUndo={() => doc.undo()} spread={view === "split"} pinned bind:sideOpen>
  {#snippet actions()}
    {#if menu || editable}
      <DropdownMenu.Root>
        <DropdownMenu.Trigger>
          {#snippet child({ props })}<Button {...props} variant="ghost" size="icon" class="text-muted-foreground" aria-label="More for this {singular}"><Ellipsis class="h-4 w-4" /></Button>{/snippet}
        </DropdownMenu.Trigger>
        <DropdownMenu.Content align="end">
          {@render menu?.()}
          {#if editable}
            {#if menu}<DropdownMenu.Separator />{/if}
            <DropdownMenu.Item class="text-destructive [&>svg:first-child]:text-destructive" onclick={() => (deleteOpen = true)}><Trash2 /> Delete {singular}…</DropdownMenu.Item>
          {/if}
        </DropdownMenu.Content>
      </DropdownMenu.Root>
    {/if}
    {#if open}<Button onclick={() => save.mutate()} disabled={save.isPending || !doc.dirty || !!doc.theirs || !canManage} title={canManage ? undefined : readOnlyReason("content.manage")}><span>Save{" "}<span class="max-sm:sr-only">{singular}</span></span></Button>{/if}
  {/snippet}
  {#snippet notices()}
    {#if !canManage && open}<ReadOnly needs="content.manage" />{/if}
    {#if query.isError}<StateBlock state="stale" cause={query.error} message="Could not refresh this {singular}" onRetry={() => void query.refetch()} />{/if}
    <Conflict {doc} what="This {singular}" />
    {#if deletedAt}
      <Notice icon={Trash2} title="Deleted {relativeTime(deletedAt)}" description="Hosts no longer get this {singular}.">
        {#snippet action()}{#if canManage && !origin}<Button size="sm" variant="outline" disabled={restoring} onclick={onRestore}>Restore {singular}</Button>{/if}{/snippet}
      </Notice>
    {/if}
  {/snippet}
  {#snippet children(room)}
    <DocumentText id={textId} label={textLabel} bind:value={text} {head} {placeholder} readonly={!editable} wide={room.wide} beside={room.beside} bind:view>
      {#snippet tools()}
        {#if origin}<p class="flex min-w-0 items-center gap-1.5 text-body-sm text-muted-foreground"><Lock class="h-3.5 w-3.5 shrink-0" aria-hidden="true" /><span>{@render origin()}, read only</span></p>{/if}
        {#if editable}{@render textTools?.()}{/if}
        {#if !room.beside}<IconAction label="Details" onclick={() => (sideOpen = true)}><PanelRight /></IconAction>{/if}
      {/snippet}
    </DocumentText>
  {/snippet}
  {#snippet side()}{@render details({ editable })}{/snippet}
</EditorFrame>

<ConfirmDialog bind:open={deleteOpen} title="Delete {title}?" description={deleteConsequence(singular)} confirmLabel="Delete {singular}" destructive busy={deleting} onConfirm={onDelete} />
