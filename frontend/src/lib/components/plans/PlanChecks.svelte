<script lang="ts">
  /** The checks an agent ran for a step, read when the step is open. A failed one is plain text: agent work, not the operator's (C1). */
  import { createQuery } from "@tanstack/svelte-query";
  import { plansApi, planKeys } from "#lib/api/plans.ts";
  import { StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import { LONE_LINK } from "#lib/components/workflows/helpers.ts";
  import { checkCounts, checkOutcomeWord, logWords, shortSha } from "./plan-model.ts";

  let { planId, stepKey }: { planId: string; stepKey: string } = $props();
  const checks = createQuery(() => ({ queryKey: planKeys.checks(planId, stepKey), queryFn: () => plansApi.checks(planId, stepKey) }));
</script>

{#if checks.isPending}
  <StateBlock state="loading" message={`Loading checks of ${stepKey}`} rows={2} />
{:else if checks.isError && !checks.data}
  <StateBlock state="error" cause={checks.error} message={`Could not load the checks: ${checks.error.message}`} onRetry={() => void checks.refetch()} />
{:else if checks.data}
  <ul class="divide-y" aria-label={`Checks of ${stepKey}`}>
    {#each checks.data.items as check (check.id)}
      {@const log = logWords(check.log_ref)}
      {@const counts = checkCounts(check.counts)}
      <li class="flex flex-wrap items-baseline gap-x-3 py-1.5">
        <span class="min-w-0 flex-1 [overflow-wrap:anywhere] sm:flex-initial">{check.name}</span>
        <span class="fact-line order-last min-w-0 basis-full text-body-sm text-muted-foreground sm:order-none sm:flex-1 sm:basis-0">
          <span class={check.outcome === "pass" ? undefined : "font-medium text-foreground"}>{checkOutcomeWord(check.outcome)}</span>
          {#if counts}<span class="tabular-nums">{counts}</span>{/if}
          {#if check.commit_sha}<span><span class="font-mono text-caption">{shortSha(check.commit_sha)}</span></span>{/if}
          {#if log}<span>{#if check.log_ref?.kind === "url" && /^https?:\/\//.test(check.log_ref.ref)}<a class={LONE_LINK} href={check.log_ref.ref} rel="noreferrer noopener" target="_blank">{log.text}</a>{:else}{log.text}{/if}</span>{/if}
        </span>
        <Timestamp value={check.ran_at} compact class="shrink-0 text-body-sm text-muted-foreground" />
      </li>
    {/each}
  </ul>
  {#if checks.data.next_cursor}<p class="mt-1 text-body-sm text-muted-foreground">The newest {checks.data.items.length} checks.</p>{/if}
{/if}
