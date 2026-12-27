<script lang="ts">
  /** One design under review, below its row: what it is, the latest run in full, and folded the earlier runs and the files. */
  import { createQuery } from "@tanstack/svelte-query";
  import BoardText from "#lib/components/board/BoardText.svelte";
  import { MoreOptions, StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import { fetchSlopJob, projectKeys, type SlopJobSummary } from "#lib/api/projects.ts";
  import { formatBytes, relativeTime } from "#lib/utils/format.ts";
  import { resultWords, runName } from "./review-text.ts";
  import ReviewRun from "./ReviewRun.svelte";

  let { slug, job }: { slug: string; job: SlopJobSummary } = $props();

  const query = createQuery(() => ({ queryKey: projectKeys.slopJob(slug, job.job_id), queryFn: () => fetchSlopJob(slug, job.job_id) }));
  const detail = $derived(query.data);
  const latest = $derived(detail?.runs[0]);
  const files = $derived(detail?.files ?? []);
  const kept = $derived(files.filter((file) => !file.removed).length);
</script>

{#if query.isError && !detail}<StateBlock state="error" message="Could not load this review" cause={query.error} onRetry={() => void query.refetch()} />
{:else if !detail}<StateBlock state="loading" message="Loading the review" rows={3} />
{:else}
  <div class="space-y-5">
    {#if query.isError}<StateBlock state="stale" message="Could not refresh this review" onRetry={() => void query.refetch()} />{/if}
    {#if detail.job.description}<BoardText text={detail.job.description} quiet />{/if}
    {#if latest}
      <section class="space-y-3">
        <h3 class="text-h3">{runName(latest)} <span class="text-body-sm font-normal text-muted-foreground">· <Timestamp value={latest.created_at} /></span></h3>
        <ReviewRun run={latest} />
      </section>
    {:else}<p class="text-body-sm text-muted-foreground">An agent starts the review.</p>{/if}
    <div>
      {#each detail.runs.slice(1) as run (run.run_id)}
        <MoreOptions label="{runName(run)} {relativeTime(run.created_at)}" summary={resultWords(run, true)}><div class="pb-3 pl-5"><ReviewRun {run} /></div></MoreOptions>
      {/each}
      {#if files.length}
        <MoreOptions label={kept === 1 ? "1 file" : `${kept} files`}>
          <ul class="divide-y pl-5" aria-label="Files">
            {#each files as file (file.path)}
              <li class="flex flex-wrap items-baseline justify-between gap-x-4 py-2">
                <code class="min-w-0 font-mono text-body-sm [overflow-wrap:anywhere]" class:line-through={file.removed}>{file.path}</code>
                <span class="text-body-sm text-muted-foreground">{file.removed ? "Removed" : `Version ${file.rev} · ${formatBytes(file.size_bytes)}`}</span>
              </li>
            {/each}
          </ul>
        </MoreOptions>
      {/if}
    </div>
    <p class="text-body-sm text-muted-foreground">By {detail.job.created_by} · Job <code class="font-mono text-caption">{job.job_id.slice(0, 8)}</code>{#if latest?.slop_version}{" · "}Scanner {latest.slop_version}{/if}</p>
  </div>
{/if}
