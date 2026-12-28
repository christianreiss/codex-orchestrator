<script lang="ts">
  /** Programs the assistant ran: one quiet line, folded; open it for the code and what it printed. */
  import { codeLabel, type CodePart } from "#lib/chat/parts.ts";
  import Activity from "./Activity.svelte";
  import CodeView from "./CodeView.svelte";

  let { runs }: { runs: CodePart[] } = $props();
  const NAMES: Record<string, string> = { python: "Python", javascript: "JavaScript", bash: "Bash" };
</script>

{#snippet one(run: CodePart)}
  <p class="mb-1 text-caption text-muted-foreground">{NAMES[run.language] ?? run.language}</p>
  <CodeView text={run.code} language={run.language} label="Code" class="max-h-80" />
  {#if run.output !== null}
    <p class="mb-1 mt-2 text-caption text-muted-foreground">Output</p>
    {#if run.output}<CodeView text={run.output} label="Output" class="max-h-60" />{:else}<p class="text-body-sm text-muted-foreground">No output.</p>{/if}
  {/if}
{/snippet}

<Activity label={codeLabel(runs)} live={runs.some((r) => r.state === "running")} failed={runs.some((r) => r.state === "failed")}>
  {#if runs.length === 1}
    {@render one(runs[0])}
  {:else}
    {#each runs as run, i (run.id)}
      <Activity label={`${i + 1}. ${codeLabel([run])}`} failed={run.state === "failed"} live={run.state === "running"}>{@render one(run)}</Activity>
    {/each}
  {/if}
</Activity>
