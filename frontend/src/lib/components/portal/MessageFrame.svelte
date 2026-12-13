<script lang="ts">
  import type { Snippet } from "svelte";
  import { formatDateTime, formatTime } from "#lib/utils/format.ts";
  import { cn } from "#lib/utils/cn.ts";
  /**
   * `lead` sits before the name (an avatar), `meta` after it (who answered);
   * `muted` gives the operator background without the "Operator" tag (Chatty's
   * own "You" messages). `class` replaces the default vertical rhythm.
   */
  let { id, name, createdAt, operator = false, important = false, muted = false, class: className, lead, meta, children, actions }: {
    id: string; name: string; createdAt: string; operator?: boolean; important?: boolean; muted?: boolean; class?: string;
    lead?: Snippet; meta?: Snippet; children: Snippet; actions?: Snippet;
  } = $props();
</script>

<article {id} tabindex="-1" aria-label={`${important ? "Important message" : "Message"} from ${name}`}
  class={cn("message-frame mx-auto my-6 w-full max-w-[75ch] min-w-0 text-body-sm focus-visible:ring-2 focus-visible:ring-ring", important ? "rounded border border-destructive bg-destructive-muted p-3" : operator || muted ? "rounded bg-muted p-3" : "", className)}>
  <header class="mb-1 flex min-w-0 items-center gap-2">
    {#if lead}{@render lead()}{/if}
    <span class="min-w-0 flex-1 break-words font-semibold">{name}{#if operator}<span class="ml-2 text-caption font-normal text-muted-foreground">Operator</span>{/if}{#if meta}{@render meta()}{/if}</span>
    <time datetime={createdAt} title={formatDateTime(createdAt)} aria-label={formatDateTime(createdAt)} class="shrink-0 text-caption text-muted-foreground">{formatTime(createdAt)}</time>
  </header>
  {@render children()}
  {#if actions}<footer class="mt-3 flex flex-wrap items-center gap-3 text-caption text-muted-foreground">{@render actions()}</footer>{/if}
</article>
