<script lang="ts">
  /** Every published version of a workflow: why it was published, what it changed, and the way back to it. */
  import { createInfiniteQuery } from "@tanstack/svelte-query";
  import { resolve } from "$app/paths";
  import { workflowsApi, workflowKeys, type WorkflowDefinition } from "#lib/api/workflows.ts";
  import { StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import OpenRow from "./OpenRow.svelte";
  import { LONE_LINK } from "./helpers";
  import WorkflowVersionDiff from "./WorkflowVersionDiff.svelte";

  type Props = { open: boolean; slug: string; current: WorkflowDefinition; canManage: boolean; onView: (version: number) => void; onRestore: (version: number) => void };
  let { open = $bindable(), slug, current, canManage, onView, onRestore }: Props = $props();
  const versions = createInfiniteQuery(() => ({
    queryKey: workflowKeys.versions(slug),
    queryFn: ({ pageParam }: { pageParam: string | undefined }) => workflowsApi.versions(slug, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last: { next_cursor: string | number | null }) => (last.next_cursor == null ? undefined : String(last.next_cursor)),
    enabled: open,
  }));
  const items = $derived([...(versions.data?.pages.flatMap((page) => page.items) ?? [])].sort((a, b) => b.version - a.version));
</script>

<Sheet.Root bind:open>
  <Sheet.Content class="flex w-full flex-col gap-4 sm:max-w-xl">
    <Sheet.Header><Sheet.Title>Versions</Sheet.Title><Sheet.Description class="truncate">{current.document.title}</Sheet.Description></Sheet.Header>
    <div class="-mx-2 min-h-0 flex-1 overflow-y-auto px-2">
      {#if versions.isPending}<StateBlock state="loading" message="Loading versions" />
      {:else if versions.isError && !items.length}<StateBlock state="error" cause={versions.error} message="Could not load the versions." onRetry={() => versions.refetch()} />
      {:else}
        <ul class="divide-y" aria-label="Published versions">
          {#each items as item (item.version)}
            <li class="py-1">
              <OpenRow title={item.reason || "No reason given"} bodyClass="pl-[1.875rem]">
                {#snippet leading()}<span class="min-w-5 shrink-0 text-body tabular-nums text-muted-foreground"><span class="sr-only">Version </span>{item.version}</span>{/snippet}
                {#snippet meta()}{#if item.version === current.version}current{/if}{/snippet}
                {#snippet end()}<Timestamp value={item.created_at} compact />{/snippet}
                <div class="space-y-4">
                  <WorkflowVersionDiff diff={item.diff} />
                  {#if item.source_run_id}<a class="{LONE_LINK} text-body" href={resolve(`workflows/runs/${item.source_run_id}`)}>The evaluation that published it</a>{/if}
                  <div class="flex flex-wrap items-center gap-2">
                    {#if item.version !== current.version}
                      <Button size="sm" variant="outline" onclick={() => onView(item.version)}>Read version {item.version}</Button>
                      {#if canManage}<Button size="sm" variant="ghost" onclick={() => onRestore(item.version)}>Restore…</Button>{/if}
                    {/if}
                    <CopyButton value={item.sha256} label="Copy digest" subject={`digest of version ${item.version}`} variant="ghost" size="sm" toastMessage="Digest copied" />
                  </div>
                </div>
              </OpenRow>
            </li>
          {/each}
        </ul>
        {#if versions.hasNextPage}<Button class="mt-3" variant="outline" size="sm" disabled={versions.isFetchingNextPage} onclick={() => versions.fetchNextPage()}>More versions</Button>{/if}
        {#if versions.isError}<StateBlock state="error" cause={versions.error} message="Could not load more versions." onRetry={() => versions.refetch()} />{/if}
      {/if}
    </div>
  </Sheet.Content>
</Sheet.Root>
