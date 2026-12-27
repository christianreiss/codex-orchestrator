<script lang="ts">
  /**
   * One run of a design review: what the reviewer says, then the open findings, the gravest first, and
   * folded those the code itself explains. Agents fix them, so nothing here is an alarm.
   */
  import { MoreOptions } from "#lib/components/page/index.ts";
  import type { SlopFinding, SlopJobDetail } from "#lib/api/projects.ts";
  import { bySeverity, explained, running } from "./review-text.ts";

  let { run }: { run: SlopJobDetail["runs"][number] } = $props();
  const groups = $derived(bySeverity(run.report?.findings ?? []));
  const settled = $derived((run.report?.findings ?? []).filter(explained));
</script>

{#snippet list(findings: SlopFinding[])}
  <ul class="mt-1 divide-y">
    {#each findings as finding (finding.id)}
      {@const note = finding.suppression || finding.remedy}
      <li class="py-2.5">
        <p class="max-w-[44rem] text-body [overflow-wrap:anywhere]">{finding.message}</p>
        {#if note}<p class="max-w-[44rem] text-body-sm text-muted-foreground [overflow-wrap:anywhere]">{note}</p>{/if}
        <p class="mt-0.5 text-body-sm text-muted-foreground [overflow-wrap:anywhere]"><code class="font-mono text-caption">{finding.location}</code> · {finding.rule} · {explained(finding) ? finding.priority : finding.kind === "measured" ? "Measured" : "Judged"}</p>
      </li>
    {/each}
  </ul>
{/snippet}

<div class="space-y-4">
  {#if run.verdict?.summary}<p class="max-w-[44rem] whitespace-pre-wrap text-body [overflow-wrap:anywhere]">{run.verdict.summary}</p>{/if}
  {#if run.error}<p class="max-w-[44rem] whitespace-pre-wrap text-body-sm text-muted-foreground [overflow-wrap:anywhere]">{run.error}</p>{/if}
  {#each groups as group (group.code)}
    <section>
      <h4 class="section-label flex gap-1.5"><span>{group.code}</span><span>{group.words}</span><span class="font-normal tabular-nums">{group.findings.length}</span></h4>
      {@render list(group.findings)}
    </section>
  {:else}
    {#if run.report}<p class="text-body-sm text-muted-foreground">No {settled.length ? "open findings" : "findings"} in this run.</p>
    {:else if running(run)}<p class="text-body-sm text-muted-foreground">The findings appear here when the run is done.</p>{/if}
  {/each}
  {#if settled.length}<MoreOptions label="Explained in the code" summary={String(settled.length)}>{@render list(settled)}</MoreOptions>{/if}
  {#if run.report?.errors.length}
    <section>
      <h4 class="section-label">Not checked</h4>
      <ul class="mt-1 space-y-1 text-body-sm text-muted-foreground">{#each run.report.errors as problem, i (i)}<li class="[overflow-wrap:anywhere]">{problem}</li>{/each}</ul>
    </section>
  {/if}
</div>
