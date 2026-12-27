<script lang="ts">
  /**
   * The Library's editor: the text takes the room and scrolls by itself, what belongs to it stands in a
   * slim column beside it. Where two do not fit, that column is a sheet the caller opens (`sideOpen`).
   */
  import type { Snippet } from "svelte";
  import { MediaQuery } from "svelte/reactivity";
  import Undo2 from "@lucide/svelte/icons/undo-2";
  import { DraftGuard, IconAction, PageShell, SaveState } from "#lib/components/page/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { cn } from "#lib/utils/cn.ts";

  /** `wide`: there is room for two columns. `beside`: the side column stands next to the text. `filled`: the text has the window's height and scrolls inside it. */
  type Room = { wide: boolean; beside: boolean; filled: boolean };
  type Props = {
    title: string;
    width?: "default" | "wide";
    dirty?: boolean;
    pending?: boolean;
    saved?: boolean;
    savedLabel?: string;
    error?: unknown;
    onUndo?: () => void;
    /** Icons, the More menu, and Save last. */
    actions?: Snippet;
    subheader?: Snippet;
    /** Above the text: what has to be known before anything is changed. */
    notices?: Snippet;
    children: Snippet<[Room]>;
    side?: Snippet<[Room]>;
    sideLabel?: string;
    sideOpen?: boolean;
    /** The text needs the whole width, so the column stays a sheet on a wide window too. */
    spread?: boolean;
    /** The text scrolls inside the window at every width; otherwise a small window scrolls the page. */
    pinned?: boolean;
  };
  let { title, width = "wide", dirty = false, pending = false, saved = false, savedLabel, error = null, onUndo, actions: ownActions, subheader, notices, children, side, sideLabel = "Details", sideOpen = $bindable(false), spread = false, pinned = false }: Props = $props();

  const large = new MediaQuery("(min-width: 1200px)");
  const beside = $derived(!!side && large.current && !spread);
  const room = $derived<Room>({ wide: large.current, beside, filled: pinned || large.current });
</script>

<DraftGuard {dirty} />
<PageShell {title} {width} {subheader} inlineActions class={cn(room.filled && "h-full min-h-[34rem]")}>
  {#snippet actions()}
    {#if !error}<div class="max-sm:sr-only"><SaveState {pending} {dirty} {saved} {savedLabel} /></div>{/if}
    {#if dirty && !pending && onUndo}<IconAction label="Undo changes" onclick={onUndo}><Undo2 /></IconAction>{/if}
    {@render ownActions?.()}
  {/snippet}
  {#if error}<SaveState {error} />{/if}
  {@render notices?.()}
  <div class={cn("flex min-w-0 flex-1 border-t [nav+&]:-mt-4 [nav+&]:border-t-0", room.filled && "-mb-6 min-h-0 md:-mb-12")}>
    <div class="flex min-h-0 min-w-0 flex-1 flex-col">{@render children(room)}</div>
    {#if side && beside}
      <aside aria-label={sideLabel} class="w-[21.5rem] shrink-0 overflow-y-auto border-l pb-10 pl-6 pr-2 pt-5">{@render side(room)}</aside>
    {/if}
  </div>
</PageShell>

{#if side && !beside}
  <Sheet.Root bind:open={sideOpen}>
    <Sheet.Content side="right" focusSelf class="flex w-full flex-col sm:max-w-md">
      <Sheet.Header><Sheet.Title>{sideLabel}</Sheet.Title><Sheet.Description class="sr-only">{title}</Sheet.Description></Sheet.Header>
      <!-- The page's own save state is behind this sheet. -->
      {#if dirty || pending}<SaveState {pending} {dirty} />{/if}
      <div>{@render side(room)}</div>
    </Sheet.Content>
  </Sheet.Root>
{/if}
