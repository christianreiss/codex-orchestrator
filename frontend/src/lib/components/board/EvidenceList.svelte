<script lang="ts">
  /**
   * What was checked and decided on a card. Evidence counts for one version of the card: the current one
   * is open, earlier ones are folded. A free board records checks and decisions only.
   */
  import { MoreOptions, Timestamp } from "#lib/components/page/index.ts";
  import type { EvidenceView } from "#lib/api/board.ts";

  type Props = { evidence: readonly EvidenceView[]; template: "free" | "evidence"; cycle: number; nameOf: (id: string) => string };
  let { evidence, template, cycle, nameOf }: Props = $props();

  const KIND: Record<string, string> = {
    verification: "Check", decision: "Decision", release: "Release", acceptance: "Acceptance", qa: "QA",
    test_note: "Test note", test_return: "Returned from test", qa_finding: "QA finding", abort_reason: "Stopped", correction_reason: "Correction", discard_reason: "Discarded",
  };
  const RESULT: Record<string, string> = { passed: "passed", failed: "failed", not_checked: "not checked", not_applicable: "not applicable" };
  const shown = $derived(template === "free" ? evidence.filter((row) => row.kind === "verification" || row.kind === "decision") : evidence);
  const current = $derived(template === "free" ? shown : shown.filter((row) => row.cycle === cycle));
  const earlier = $derived(template === "free" ? [] : [...new Set(shown.map((row) => row.cycle))].filter((version) => version !== cycle).sort((a, b) => b - a));

  function headline(row: EvidenceView): string {
    if (row.kind === "release") return `Release ${row.version ?? ""}${row.basis === "confirmed" ? ", production confirmed" : ""}`.trim();
    if (row.kind === "acceptance") return row.basis === "customer" ? `Accepted by ${nameOf(row.created_by)}` : "Accepted by the customer";
    return KIND[row.kind] ?? row.kind;
  }
</script>

{#snippet list(rows: readonly EvidenceView[])}
  <ul class="space-y-3 text-body-sm">
    {#each rows as row (row.id)}
      <li class="min-w-0">
        <p class="flex min-w-0 flex-wrap items-baseline gap-x-2 text-muted-foreground">
          <span class="font-medium text-foreground">{headline(row)}{#if row.result}{" "}<span class={row.result === "failed" ? "text-destructive" : undefined}>{RESULT[row.result] ?? row.result}</span>{/if}</span>
          {#if row.verification_kind}<span>{row.verification_kind}</span>{/if}
          {#if row.checked_ref}<span class="break-all font-mono text-caption">{row.checked_ref}</span>{/if}
          <span class="ml-auto whitespace-nowrap">{nameOf(row.created_by)}, <Timestamp value={row.created_at} compact /></span>
        </p>
        {#if row.body_preview}<p class="whitespace-pre-wrap break-words">{row.body_preview}{(row.body_length ?? 0) > row.body_preview.length ? "…" : ""}</p>{/if}
      </li>
    {/each}
  </ul>
{/snippet}

{#if current.length}{@render list(current)}
{:else}<p class="text-body-sm text-muted-foreground">{template === "free" ? "Nobody recorded a check or a decision yet." : "Nothing recorded for this version yet."}</p>{/if}
{#each earlier as version (version)}
  {@const rows = shown.filter((row) => row.cycle === version)}
  <MoreOptions label="Version {version}" summary={`${rows.length} ${rows.length === 1 ? "entry" : "entries"}, no longer counted`}>{@render list(rows)}</MoreOptions>
{/each}
