<script lang="ts">
  /**
   * Overview → Provider: one line per fleet-enabled engine the server paces, with the verdict
   * in words, the server's sentence and its age, linking to the details on Accounts (NAV-1).
   * Context, not an alarm: nothing here is counted in Needs you.
   */
  import { untrack } from "svelte";
  import { base } from "$app/paths";
  import { Section, StateBlock, Timestamp } from "$lib/components/page";
  import { Badge } from "$lib/components/ui/badge";
  import { Button } from "$lib/components/ui/button";
  import { paceQuery, type PaceVerdict } from "$lib/api/accounts";
  import { engineLabel } from "$lib/constants/engines";
  import { loadFailure } from "$lib/api/access-denied";
  import { useFleetEngines } from "$lib/engines/fleet-engines";
  import { VERDICTS, paceEngines, verdictAnnouncement } from "$lib/components/accounts/pace";

  let { class: className }: { class?: string } = $props();
  const fleet = useFleetEngines();
  const query = paceQuery();
  const shown = $derived(paceEngines($query.data, $fleet.enabled));
  const stale = $derived($query.isError && Boolean($query.data));

  let announced: Map<string, PaceVerdict> | null = null;
  let announcement = $state("");
  $effect(() => {
    const list = shown;
    if (!$query.data) return;
    untrack(() => {
      const text = verdictAnnouncement(announced, list, engineLabel);
      if (text) announcement = text;
      announced = new Map([...(announced ?? []), ...list.map((p) => [p.engine, p.verdict] as const)]);
    });
  });
</script>

<p class="sr-only" aria-live="polite" aria-atomic="true">{announcement}</p>

{#if $query.isPending || shown.length || ($query.isError && !$query.data)}
  <Section id="pace" title="Quota pace" description="Whether each engine's current burn rate uses the quota that would expire at its resets without running dry." class={className}>
    {#if $query.isPending}
      <StateBlock state="loading" rows={2} />
    {:else if !$query.data}
      <StateBlock state="error" cause={$query.error} message={String(loadFailure($query.error, "Could not load quota pace") ?? "Could not load quota pace")} onRetry={() => $query.refetch()} />
    {:else}
      <ul class="divide-y divide-border border-y" aria-label="Quota pace by engine">
        {#each shown as p (p.engine)}
          {@const verdict = VERDICTS[p.verdict] ?? VERDICTS.unknown}
          <li class="flex flex-col gap-1 py-2 sm:flex-row sm:items-baseline sm:gap-3" data-testid="pace-summary-row">
            <span class="flex shrink-0 flex-wrap items-baseline gap-2 sm:w-48">
              <span class="font-medium">{engineLabel(p.engine)}</span>
              <Badge variant={verdict.variant}>{verdict.label}</Badge>
            </span>
            <p class="min-w-0 flex-1 text-body-sm">{p.text.sentence}</p>
            <span class="flex shrink-0 flex-wrap items-baseline gap-x-3 gap-y-1 text-caption text-muted-foreground">
              <span>Updated <Timestamp value={p.computed_at} live />{#if stale} <Badge variant="warning">Stale</Badge>{/if}</span>
              <a class="text-body-sm text-primary underline-offset-2 hover:underline" href={`${base}/accounts?engine=${p.engine}#pace-${p.engine}`}>Details in Accounts<span class="sr-only"> for {engineLabel(p.engine)}</span></a>
            </span>
          </li>
        {/each}
      </ul>
      {#if stale}
        <p class="mt-2 text-body-sm text-warning" role="alert">
          Could not load quota pace, showing the last result.
          <Button size="sm" variant="outline" class="ml-1" onclick={() => $query.refetch()} disabled={$query.isFetching}>Retry quota pace</Button>
        </p>
      {/if}
    {/if}
  </Section>
{/if}
