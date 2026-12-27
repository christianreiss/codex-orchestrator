<script lang="ts">
  /**
   * Settings that belong together: a heading and one rounded list of `SettingsRow`s. The page shows what
   * is set, not forms; a row opens its own editor. While its values load, or when they could not, the
   * group says so itself (`loading`, `failed`) and shows no rows.
   */
  import type { Snippet } from "svelte";
  import Info from "@lucide/svelte/icons/info";
  import { InfoTip } from "#lib/components/ui/tooltip/index.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { INFO_MARK, INFO_ROOM } from "./info-mark.ts";
  import Panel from "./Panel.svelte";
  import StateBlock from "./StateBlock.svelte";

  type Props = {
    title: string;
    description?: string;
    id?: string;
    hideTitle?: boolean;
    actions?: Snippet;
    /** The finer print behind an info mark beside the title, when it is about every row of the group. */
    info?: Snippet;
    /** What is loading ("Loading speech input"); the rows follow once it is there. */
    loading?: string | false;
    rows?: number;
    /** The load failed and there is nothing to show. */
    failed?: { message: string; cause?: unknown; onRetry?: () => void; retryLabel?: string } | false | null;
    children: Snippet;
    class?: string;
  };
  let { title, description, id, hideTitle = false, actions, info, loading = false, rows = 3, failed = null, children, class: className }: Props = $props();
</script>

<section {id} aria-label={hideTitle ? title : undefined} class={cn("min-w-0 scroll-mt-20", className)}>
  {#if !hideTitle}
    <div class="mb-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
      <div class="min-w-0">
        <div class={cn("min-w-0", info && INFO_ROOM)}>
          <h2 class="inline text-h2">{title}</h2>{#if info}<InfoTip label="About {title}" side="top" class={INFO_MARK}><Info class="h-3.5 w-3.5" aria-hidden="true" />{#snippet content()}<div class="space-y-1.5 text-body-sm">{@render info?.()}</div>{/snippet}</InfoTip>{/if}
        </div>
        {#if description}<p class="text-body-sm text-muted-foreground">{description}</p>{/if}
      </div>
      {#if actions}<div class="flex items-center gap-2">{@render actions()}</div>{/if}
    </div>
  {/if}
  {#if failed}
    <StateBlock state="error" cause={failed.cause} message={failed.message} onRetry={failed.onRetry} retryLabel={failed.retryLabel} />
  {:else}
    <Panel>
      {#if loading}<div class="px-4 py-1"><StateBlock state="loading" {rows} message={loading} /></div>{:else}{@render children()}{/if}
    </Panel>
  {/if}
</section>
