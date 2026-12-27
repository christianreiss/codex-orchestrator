<script lang="ts">
  /** A new report for one project, in a side sheet: what kind, a title and what it is about. A closed sheet keeps its draft. */
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import { DraftGuard, SaveState, SegmentedControl } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { createFeedback, projectKeys } from "#lib/api/projects.ts";
  import type { ProjectFeedbackType } from "#lib/api/types.ts";
  import { askDiscard } from "#lib/utils/discard.svelte.ts";
  import { focusInvalid } from "#lib/utils/first-focus.ts";
  import { sentence } from "./report-model";

  type Props = { slug: string; open: boolean; onCreated?: () => void };
  let { slug, open = $bindable(), onCreated }: Props = $props();

  const TYPES: ProjectFeedbackType[] = ["feature", "bug", "issue", "test", "note"];
  const qc = useQueryClient();
  let type = $state<ProjectFeedbackType>("feature");
  let title = $state("");
  let body = $state("");
  /** Sent with something missing. */
  let asked = $state(false);
  $effect(() => { if (!open) asked = false; });
  const dirty = $derived(!!(title || body));
  function clear() { type = "feature"; title = ""; body = ""; open = false; }
  async function cancel() {
    if (dirty && !(await askDiscard("Discard the new report?"))) return;
    mutation.reset();
    clear();
  }
  function send(event: SubmitEvent) {
    event.preventDefault();
    if (mutation.isPending) return;
    if (title.trim() && body.trim()) return mutation.mutate();
    asked = true;
    void focusInvalid(event.currentTarget as HTMLFormElement);
  }

  const mutation = createMutation(() => ({
    mutationFn: () => createFeedback(slug, { type, title: title.trim(), body: body.trim() }),
    onSuccess: () => { toast.success("Report added"); clear(); onCreated?.(); },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: projectKeys.feedback(slug) });
      void qc.invalidateQueries({ queryKey: projectKeys.detail(slug) });
    },
  }));
</script>

<DraftGuard {dirty} />
<Sheet.Root bind:open>
  <Sheet.Content side="right" class="flex w-full flex-col sm:max-w-lg">
    <Sheet.Header>
      <Sheet.Title>New report</Sheet.Title>
      <Sheet.Description class="sr-only">A feature request, bug, issue, test result or note for this project</Sheet.Description>
    </Sheet.Header>
    <form id="new-project-report" class="flex flex-1 flex-col gap-5 pb-5" novalidate onsubmit={send}>
      <SegmentedControl compact label="Kind of report" options={TYPES.map((value) => ({ value, label: sentence(value) }))} value={type} onChange={(kind) => (type = kind)} />
      <FormField id="pr-title" label="Title" error={asked && !title.trim() ? "Give the report a title." : undefined}>
        {#snippet children({ describedBy, invalid })}<Input id="pr-title" bind:value={title} required autocomplete="off" placeholder="In one sentence" aria-describedby={describedBy} aria-invalid={invalid} />{/snippet}
      </FormField>
      <FormField id="pr-body" label="Description" error={asked && !body.trim() ? "Describe it in a few words." : undefined}>
        {#snippet children({ describedBy, invalid })}<Textarea id="pr-body" bind:value={body} required rows={6} aria-describedby={describedBy} aria-invalid={invalid} />{/snippet}
      </FormField>
      {#if mutation.isError}<SaveState error={mutation.error} />{/if}
    </form>
    <Sheet.Footer>
      <Button type="button" variant="outline" disabled={mutation.isPending} onclick={() => void cancel()}>Cancel</Button>
      <Button type="submit" form="new-project-report" disabled={mutation.isPending}>{mutation.isPending ? "Adding…" : "Add report"}</Button>
    </Sheet.Footer>
  </Sheet.Content>
</Sheet.Root>
