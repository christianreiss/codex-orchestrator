<script lang="ts">
  /** A step's checks (cold, read when the row opens): name, outcome word, counts, log, commit. Failed is plain text: agent work, not the operator's (C1). */
  import { createQuery } from "@tanstack/svelte-query";
  import { StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import { plansApi, planKeys } from "#lib/api/plans.ts";
  import { checkCounts, checkOutcomeWord, logWords, shortSha } from "./plan-model.ts";

  type Props = { planId: string; stepKey: string };
  let { planId, stepKey }: Props = $props();
  const checks = createQuery(() => ({ queryKey: planKeys.checks(planId, stepKey), queryFn: () => plansApi.checks(planId, stepKey) }));
</script>

{#if checks.isPending}
  <StateBlock state="loading" message={`Loading checks of ${stepKey}`} rows={2} />
{:else if checks.isError}
  <StateBlock state="error" cause={checks.error} message={`Could not load the checks: ${checks.error.message}`} onRetry={() => void checks.refetch()} />
{:else if !checks.data.items.length}
  <p class="text-body-sm text-muted-foreground">No checks recorded.</p>
{:else}
  <ul class="divide-y rounded-md border text-body-sm" aria-label={`Checks of ${stepKey}`}>
    {#each checks.data.items as check (check.id)}
      {@const log = logWords(check.log_ref)}
      <li class="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 px-3 py-1.5">
        <span class="min-w-0 font-medium [overflow-wrap:anywhere]">{check.name}</span>
        <span>{checkOutcomeWord(check.outcome)}</span>
        {#if checkCounts(check.counts)}<span class="tabular-nums text-muted-foreground">{checkCounts(check.counts)}</span>{/if}
        {#if check.commit_sha}<span class="break-all font-mono text-caption text-muted-foreground">{shortSha(check.commit_sha)}</span>{/if}
        {#if log}
          {#if check.log_ref?.kind === "url" && !log.expired && /^https?:\/\//.test(check.log_ref.ref)}<a class="underline" href={check.log_ref.ref} rel="noreferrer noopener" target="_blank">{log.text}</a>{:else}<span class="text-muted-foreground">{log.text}</span>{/if}
        {/if}
        <Timestamp value={check.ran_at} class="text-muted-foreground" />
      </li>
    {/each}
  </ul>
  {#if checks.data.next_cursor}<p class="mt-1 text-body-sm text-muted-foreground">Showing the newest {checks.data.items.length} checks.</p>{/if}
{/if}
