<script lang="ts">
  /**
   * Designs agents put up for review, and how the latest run went. Read-only: agents create, run and close
   * the reviews with their own tools. One disappears when it is closed or a day after its last activity.
   */
  import { slide } from "svelte/transition";
  import { page } from "$app/state";
  import { createQuery } from "@tanstack/svelte-query";
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  import { StateBlock, StatusDot, Timestamp } from "#lib/components/page/index.ts";
  import { PROJECT_MODULES } from "#lib/components/projects/project-modules.ts";
  import ReviewDetail from "#lib/components/projects/reviews/ReviewDetail.svelte";
  import { resultWords, running } from "#lib/components/projects/reviews/review-text.ts";
  import { accessDenied, errorText } from "#lib/api/access-denied.ts";
  import { fetchSlopJobs, projectKeys } from "#lib/api/projects.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { motionMs } from "#lib/utils/motion.ts";

  const uid = $props.id();
  const slug = $derived(page.params.slug ?? "");
  let open = $state<string | null>(null);
  $effect(() => { void slug; open = null; });

  const query = createQuery(() => ({ queryKey: projectKeys.slop(slug), queryFn: () => fetchSlopJobs(slug), enabled: slug.length > 0 }));
  // While design review is off, the notice above the tab says why there is none.
  const module = createQuery(() => ({ queryKey: PROJECT_MODULES.slop.key, queryFn: PROJECT_MODULES.slop.load }));
  const jobs = $derived(query.data?.jobs ?? []);
  const denied = $derived(accessDenied(query.error));
</script>

{#if denied}<StateBlock state="denied" capability={denied.capability} />
{:else}
  {#if query.isError}<StateBlock state={query.data ? "stale" : "error"} cause={query.error} message={query.data ? undefined : `Could not load design reviews: ${errorText(query.error)}`} onRetry={() => void query.refetch()} />{/if}
  {#if query.isLoading}<StateBlock state="loading" message="Loading design reviews" />
  {:else if query.data && !jobs.length}{#if module.data?.enabled !== false}<StateBlock state="empty" message="No design is under review" description="Agents put their designs up here. A finished review stays for a day." />{/if}
  {:else if jobs.length}
    <ul class="-mx-3 divide-y" aria-label="Design reviews">
      {#each jobs as job, i (job.job_id)}
        {@const expanded = open === job.job_id}
        <li data-row>
          <!-- On a phone the result and the time form the second line; from sm the same elements are columns of the one line. -->
          <div class={cn("relative grid min-h-11 grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-4 rounded-md px-3 py-2.5 transition-colors duration-100 hover:bg-muted sm:grid-cols-[minmax(0,1fr)_minmax(0,16rem)_8rem_1rem]", expanded && "hover:bg-transparent")}>
            <p class="min-w-0 text-body font-medium [overflow-wrap:anywhere]">{job.title}</p>
            <span class="self-center sm:order-4">
              <button type="button" class="flex justify-end text-muted-foreground outline-hidden after:absolute after:inset-0 after:rounded-md focus-visible:after:ring-2 focus-visible:after:ring-ring" aria-expanded={expanded} aria-controls="{uid}-{i}" aria-label="Details of {job.title}" onclick={() => (open = expanded ? null : job.job_id)}>
                <ChevronRight class={cn("h-4 w-4 transition-transform duration-operator", expanded && "rotate-90")} aria-hidden="true" />
              </button>
            </span>
            <p class="col-span-full flex min-w-0 flex-wrap gap-x-1 text-body-sm text-muted-foreground sm:contents">
              <span class={cn("sm:order-2", running(job.latest_run) && "inline-flex items-center gap-2 text-foreground")}>{#if running(job.latest_run)}<StatusDot state="working" />{/if}{resultWords(job.latest_run)}</span>
              <span class="whitespace-nowrap max-sm:before:mr-1 max-sm:before:content-['·'] sm:order-3"><Timestamp value={job.last_activity_at} /></span>
            </p>
          </div>
          {#if expanded}<div id="{uid}-{i}" class="px-3 pb-6 pt-1" transition:slide={{ duration: motionMs(180) }}><ReviewDetail {slug} {job} /></div>{/if}
        </li>
      {/each}
    </ul>
  {/if}
{/if}
