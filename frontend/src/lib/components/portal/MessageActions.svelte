<script lang="ts">
  /** What one message offers: Reply, and More with its exact time, copying and whatever the conversation adds. */
  import type { Snippet } from "svelte";
  import CheckIcon from "@lucide/svelte/icons/check";
  import CopyIcon from "@lucide/svelte/icons/copy";
  import EllipsisIcon from "@lucide/svelte/icons/ellipsis";
  import ReplyIcon from "@lucide/svelte/icons/reply";
  import * as Popover from "#lib/components/ui/popover/index.ts";
  import { formatDateTime } from "#lib/utils/format.ts";
  let { text, createdAt, onreply, children }: { text: string; createdAt?: string; onreply?: () => void; children?: Snippet } = $props();
  let status = $state<"" | "copied" | "failed">("");
  async function copy() {
    try { await navigator.clipboard.writeText(text); status = "copied"; }
    catch { status = "failed"; }
  }
  const button = "grid h-8 w-8 place-items-center rounded-md text-muted-foreground outline-hidden transition-colors hover:bg-secondary hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:bg-secondary data-[state=open]:text-foreground pointer-coarse:h-11 pointer-coarse:w-11 pointer-coarse:rounded-full";
</script>

{#if onreply}<button type="button" class={button} aria-label="Reply" title="Reply" onclick={onreply}><ReplyIcon class="h-4 w-4" aria-hidden="true" /></button>{/if}
<Popover.Root onOpenChange={(open) => { if (open) status = ""; }}>
  <Popover.Trigger>
    {#snippet child({ props })}<button {...props} type="button" aria-label="More message actions" title="More" class={button}><EllipsisIcon class="h-4 w-4" aria-hidden="true" /></button>{/snippet}
  </Popover.Trigger>
  <Popover.Content align="end" class="w-60 p-1.5 text-body">
    {@render children?.()}
    <button type="button" class="flex min-h-9 w-full items-center gap-2.5 rounded-md px-2.5 text-left outline-hidden transition-colors hover:bg-accent focus-visible:bg-accent pointer-coarse:min-h-11" onclick={copy}>
      {#if status === "copied"}<CheckIcon class="h-4 w-4 text-success" aria-hidden="true" />{:else}<CopyIcon class="h-4 w-4 text-muted-foreground" aria-hidden="true" />{/if}Copy full message
    </button>
    {#if status}<p role="status" class={status === "copied" ? "sr-only" : "px-2.5 pb-1 text-body-sm text-destructive"}>{status === "copied" ? "Copied full message" : "Could not copy. Select the text of the message instead."}</p>{/if}
    {#if createdAt}<p class="border-t px-2.5 pb-1 pt-1.5 text-caption font-normal text-muted-foreground max-sm:mt-1 sm:mt-1.5">{formatDateTime(createdAt)}</p>{/if}
  </Popover.Content>
</Popover.Root>
