<script lang="ts">
  /** The fields of one task: what to do. When it is done, what it waits for, reads and needs has a default. */
  import type { WorkflowDocument } from "#lib/api/workflows.ts";
  import { MoreOptions } from "#lib/components/page/index.ts";
  import { Checkbox } from "#lib/components/ui/checkbox/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { TASK_DONE, nonBlankLines } from "./helpers";

  type Props = { task: WorkflowDocument["tasks"][number]; index: number; document: WorkflowDocument; error?: string };
  let { task = $bindable(), index, document, error }: Props = $props();
  const others = $derived(document.tasks.map((other, i) => ({ id: other.id, name: other.title || `Task ${i + 1}`, number: i + 1 })).filter((other) => other.id !== task.id));
  const criteria = $derived(nonBlankLines(task.acceptance_criteria));
  const summary = $derived([criteria.length ? `${criteria.length} ${criteria.length === 1 ? "check" : "checks"}` : "done when the instructions are carried out", task.knowledge_ids.length ? `${task.knowledge_ids.length} to read` : "", task.execution_hint ? "access noted" : ""].filter(Boolean).join(", "));
  const describedBy = $derived(error ? `task-${task.id}-error` : undefined);
  let more = $state(false);
  $effect(() => { if (error && /acceptance criteri/i.test(error)) more = true; });
  const toggle = (list: string[], id: string, on: boolean) => (on ? [...list, id] : list.filter((entry) => entry !== id));
  const GROW = "[field-sizing:content] max-h-96 resize-y";
</script>

<div class="space-y-4">
  {#if error}<p id={`task-${task.id}-error`} class="text-body-sm text-destructive">{error}</p>{/if}
  <FormField id={`task-title-${index}`} label="Title" required><Input id={`task-title-${index}`} bind:value={task.title} aria-invalid={error && !task.title.trim() ? true : undefined} aria-describedby={describedBy} /></FormField>
  <FormField id={`task-instructions-${index}`} label="Instructions" required><Textarea id={`task-instructions-${index}`} rows={3} class={GROW} bind:value={task.instructions} aria-invalid={error && !task.instructions.trim() ? true : undefined} aria-describedby={describedBy} /></FormField>
  <MoreOptions bind:open={more} {summary}>
    <FormField id={`task-acceptance-${index}`} label="Done when, one per line"><Textarea id={`task-acceptance-${index}`} rows={2} class="min-h-16 {GROW}" placeholder={TASK_DONE} value={task.acceptance_criteria.join("\n")} aria-invalid={error && /acceptance criteri/i.test(error) ? true : undefined} aria-describedby={describedBy} oninput={(event) => (task.acceptance_criteria = event.currentTarget.value.split("\n"))} /></FormField>
    {#if others.length}
      <fieldset class="min-w-0"><legend class="mb-1 text-body font-medium">Waits for</legend>
        {#each others as other (other.id)}<label class="flex min-h-8 items-center gap-2.5 text-body pointer-coarse:min-h-11"><Checkbox checked={task.depends_on.includes(other.id)} onCheckedChange={(on) => (task.depends_on = toggle(task.depends_on, other.id, on === true))} /><span><span class="tabular-nums text-muted-foreground">{other.number}</span> {other.name}</span></label>{/each}
      </fieldset>
    {/if}
    {#if document.knowledge.length}
      <fieldset class="min-w-0"><legend class="mb-1 text-body font-medium">To read first</legend>
        {#each document.knowledge as source, i (source.id)}<label class="flex min-h-8 items-center gap-2.5 text-body pointer-coarse:min-h-11"><Checkbox checked={task.knowledge_ids.includes(source.id)} onCheckedChange={(on) => (task.knowledge_ids = toggle(task.knowledge_ids, source.id, on === true))} />{source.title || `Source ${i + 1}`}</label>{/each}
      </fieldset>
    {/if}
    <FormField id={`task-location-${index}`} label="Where, or which access" hint="A note for the agent. It grants nothing.">
      {#snippet children(field)}<Input id={`task-location-${index}`} aria-invalid={field.invalid} aria-describedby={field.describedBy} bind:value={task.execution_hint} />{/snippet}
    </FormField>
  </MoreOptions>
</div>
