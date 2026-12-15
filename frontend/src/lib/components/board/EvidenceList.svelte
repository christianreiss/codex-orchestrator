<script lang="ts">
  /**
   * What was checked and decided on a card. Evidence boards group it per card
   * version: the current one open, older versions collapsed (they no longer
   * count after a reopen). Free boards show verifications and decisions only.
   * Result words, never colour alone; the body preview links nowhere secret.
   */
  import * as Collapsible from "#lib/components/ui/collapsible/index.ts";
  import Timestamp from "#lib/components/page/Timestamp.svelte";
  import type { EvidenceView } from "#lib/api/board.ts";

  type Props = { evidence: readonly EvidenceView[]; template: "free" | "evidence"; cycle: number; nameOf: (id: string) => string };
  let { evidence, template, cycle, nameOf }: Props = $props();

  const KIND: Record<string, string> = {
    verification: "Verification", decision: "Decision", release: "Release", acceptance: "Acceptance", qa: "QA",
    test_note: "Test note", test_return: "Returned from test", qa_finding: "QA finding", abort_reason: "Stopped", correction_reason: "Correction", discard_reason: "Discarded",
  };
  const RESULT: Record<string, string> = { passed: "Passed", failed: "Failed", not_checked: "Not checked", not_applicable: "Not applicable" };
  const shown = $derived(template === "free" ? evidence.filter((row) => row.kind === "verification" || row.kind === "decision") : evidence);
  const cycles = $derived([...new Set(shown.map((row) => row.cycle))].sort((a, b) => b - a));

  function headline(row: EvidenceView): string {
    if (row.kind === "release") return `Release ${row.version ?? ""}${row.basis === "confirmed" ? " · production confirmed" : ""}`.trim();
    if (row.kind === "acceptance")
      return row.basis === "customer" ? `Accepted by ${nameOf(row.created_by)}` : `Recorded for the customer by ${nameOf(row.created_by)}`;
    const result = row.result ? RESULT[row.result] ?? row.result : null;
    return `${KIND[row.kind] ?? row.kind}${result ? ` · ${result}` : ""}${row.verification_kind ? ` · ${row.verification_kind}` : ""}`;
  }
</script>

{#snippet list(rows: readonly EvidenceView[])}
  <ul class="space-y-2">
    {#each rows as row (row.id)}
      <li class="min-w-0 text-body-sm">
        <p class="font-medium">{headline(row)}</p>
        {#if row.body_preview}<p class="whitespace-pre-wrap break-words text-muted-foreground">{row.body_preview}{(row.body_length ?? 0) > row.body_preview.length ? "…" : ""}</p>{/if}
        <p class="text-caption text-muted-foreground">{nameOf(row.created_by)} · <Timestamp value={row.created_at} />{#if row.checked_ref} · {row.checked_ref}{/if}</p>
      </li>
    {/each}
  </ul>
{/snippet}

{#if !shown.length}
  <p class="text-body-sm text-muted-foreground">{template === "free" ? "No verifications or decisions recorded." : "No evidence recorded for this version."}</p>
{:else if template === "free"}
  {@render list(shown)}
{:else}
  {#each cycles as version (version)}
    {@const rows = shown.filter((row) => row.cycle === version)}
    {#if version === cycle}
      <h4 class="text-body-sm font-semibold">Version {version} (current)</h4>
      {@render list(rows)}
    {:else}
      <Collapsible.Root>
        <Collapsible.Trigger class="min-h-8 text-body-sm font-medium text-muted-foreground hover:text-foreground">Version {version} · {rows.length} {rows.length === 1 ? "entry" : "entries"} (no longer current)</Collapsible.Trigger>
        <Collapsible.Content>{@render list(rows)}</Collapsible.Content>
      </Collapsible.Root>
    {/if}
  {/each}
{/if}
