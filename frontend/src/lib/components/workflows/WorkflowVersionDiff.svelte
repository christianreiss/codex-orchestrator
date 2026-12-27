<script lang="ts">
  /** What a version changed, field by field: only the lines that differ. */
  import { cn } from "#lib/utils/cn.ts";
  import { statusLabel } from "./helpers";
  import { changeLines } from "./version-diff";
  let { diff, beforeLabel = "Previous", afterLabel = "Published" }: { diff: unknown; beforeLabel?: string; afterLabel?: string } = $props();
  const entries = $derived((Array.isArray(diff) ? (diff as { field: string; before: unknown; after: unknown }[]) : []).map((entry) => ({ field: entry.field, lines: changeLines(entry.before, entry.after) })));
  const MARK = { same: " ", removed: "−", added: "+", gap: "⋯" } as const;
  const WORD = { same: "", removed: "Removed: ", added: "Added: ", gap: "" } as const;
</script>

{#if entries.length}
  <div class="space-y-4">
    <p class="flex flex-wrap gap-x-4 text-body-sm text-muted-foreground"><span><span class="font-mono text-destructive" aria-hidden="true">−</span> {beforeLabel}</span><span><span class="font-mono text-success" aria-hidden="true">+</span> {afterLabel}</span></p>
    {#each entries as entry (entry.field)}
      <section class="min-w-0" aria-label={`Changes to ${entry.field}`}>
        <h3 class="section-label mb-1">{statusLabel(entry.field)}</h3>
        <div class="max-h-80 overflow-auto rounded-lg bg-muted py-2 text-body-sm" tabindex="-1">
          {#each entry.lines as line, i (i)}
            <p class={cn("flex gap-2 px-3 py-0.5", line.kind === "removed" && "bg-destructive-muted text-destructive-muted-foreground", line.kind === "added" && "bg-success-muted text-success-muted-foreground", (line.kind === "same" || line.kind === "gap") && "text-muted-foreground")}>
              <span class="w-3 shrink-0 select-none font-mono" aria-hidden="true">{MARK[line.kind]}</span><span class="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]"><span class="sr-only">{WORD[line.kind]}</span>{line.text}</span>
            </p>
          {:else}<p class="px-3 text-muted-foreground">The same words in another order.</p>{/each}
        </div>
      </section>
    {/each}
  </div>
{:else}<p class="text-body-sm text-muted-foreground">Nothing in the text changed.</p>{/if}
