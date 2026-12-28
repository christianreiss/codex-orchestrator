<script lang="ts">
  /** A new report in a side sheet: what kind, a title and what is wrong. Everything else is optional. A closed sheet keeps its draft. */
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import { DraftGuard, MoreOptions, SaveState, SegmentedControl } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { askDiscard } from "#lib/utils/discard.svelte.ts";
  import { focusInvalid } from "#lib/utils/first-focus.ts";
  import { feedbackApi, feedbackKeys, feedbackPriorities, type FeedbackPriority, type FeedbackProbe, type FeedbackType } from "#lib/api/feedback.ts";
  import { sentence } from "./report-model";
  import { PRODUCT_NAME } from "#lib/product.ts";

  type Props = { open: boolean; onCreated: (id: string) => void };
  let { open = $bindable(), onCreated }: Props = $props();

  const KINDS: { value: FeedbackType; label: string; ask: string; missing: string }[] = [
    { value: "bug", label: "Bug", ask: "What goes wrong?", missing: "Say what goes wrong." },
    { value: "feature", label: "Feature", ask: "What should it do?", missing: "Say what it should do." },
    { value: "feedback", label: "Feedback", ask: "What do you want to say?", missing: "Say what you think." },
  ];
  const EMPTY = { title: "", description: "", component: "", priority: "normal" as FeedbackPriority, reproduction: "", expected: "", actual: "", versions: "", probe: "", pointer: "/ok", equals: "true" };
  const qc = useQueryClient();
  let type = $state<FeedbackType>("bug");
  let draft = $state({ ...EMPTY });
  let probeError = $state("");
  let more = $state(false);
  const kind = $derived(KINDS.find((entry) => entry.value === type)!);
  /** Sent once with something missing: from then on the fields say what, until the sheet is closed. */
  let asked = $state(false);
  $effect(() => { if (!open) asked = false; });
  const missing = $derived({ title: draft.title.trim() ? undefined : "Give it a title.", description: draft.description.trim() ? undefined : kind.missing });
  // The same draft keeps the same request id, so a retry after a dropped connection is replayed, not duplicated.
  let identity: { digest: string; id: string } | null = null;
  const dirty = $derived(JSON.stringify(draft) !== JSON.stringify(EMPTY));
  function clear() { draft = { ...EMPTY }; type = "bug"; more = false; identity = null; open = false; }
  async function cancel() {
    if (dirty && !(await askDiscard("Discard the new report?"))) return;
    submission.reset();
    clear();
  }

  const submission = createMutation(() => ({
    mutationFn: feedbackApi.submit,
    onSuccess: ({ feedback }) => {
      clear();
      void qc.invalidateQueries({ queryKey: feedbackKeys.all });
      toast.success("Report added");
      onCreated(feedback.id);
    },
  }));

  function submit(event: SubmitEvent) {
    event.preventDefault();
    const form = event.currentTarget as HTMLFormElement;
    let retest: FeedbackProbe | undefined;
    probeError = "";
    asked = true;
    if (missing.title || missing.description) { void focusInvalid(form); return; }
    if (draft.probe) {
      try {
        const equals: unknown = JSON.parse(draft.equals);
        if (typeof equals === "object" && equals !== null) throw new Error("not a single value");
        retest = { endpoint: draft.probe as FeedbackProbe["endpoint"], pointer: draft.pointer, equals: equals as FeedbackProbe["equals"] };
      } catch { probeError = "Use a JSON string, number, true, false or null"; more = true; void focusInvalid(form); return; }
    }
    const optional = Object.fromEntries((["reproduction", "expected", "actual", "versions"] as const).filter((key) => draft[key].trim()).map((key) => [key, draft[key]]));
    const report = { type, title: draft.title, description: draft.description, component: draft.component.trim() || "other", priority: draft.priority, ...optional, ...(retest ? { retest } : {}) };
    const digest = JSON.stringify(report);
    if (!identity || identity.digest !== digest) identity = { digest, id: crypto.randomUUID() };
    submission.mutate({ ...report, client_request_id: identity.id });
  }
</script>

<DraftGuard {dirty} />
<Sheet.Root bind:open>
  <Sheet.Content side="right" class="flex w-full flex-col sm:max-w-lg">
    <Sheet.Header>
      <Sheet.Title>New report</Sheet.Title>
      <Sheet.Description class="sr-only">A bug, a missing feature or an idea for {PRODUCT_NAME} itself</Sheet.Description>
    </Sheet.Header>
    <form id="new-report" class="flex flex-1 flex-col gap-5 pb-5" novalidate onsubmit={submit}>
      <SegmentedControl label="Kind of report" options={KINDS} value={type} onChange={(next) => (type = next)} />
      <FormField id="nr-title" label="Title" error={asked ? missing.title : undefined}>
        {#snippet children({ describedBy, invalid })}<Input id="nr-title" bind:value={draft.title} required maxlength={255} autocomplete="off" placeholder="In one sentence" aria-describedby={describedBy} aria-invalid={invalid} />{/snippet}
      </FormField>
      <FormField id="nr-description" label={kind.ask} error={asked ? missing.description : undefined}>
        {#snippet children({ describedBy, invalid })}<Textarea id="nr-description" bind:value={draft.description} required maxlength={32000} rows={6} aria-describedby={describedBy} aria-invalid={invalid} />{/snippet}
      </FormField>
      <MoreOptions bind:open={more} label="More details">
        <div class="grid gap-4 sm:grid-cols-2">
          <FormField id="nr-component" label="Component"><Input id="nr-component" bind:value={draft.component} maxlength={100} placeholder="wrapper, mcp, webui…" /></FormField>
          <FormField id="nr-priority" label="Priority"><SimpleSelect id="nr-priority" aria-label="Priority" class="w-full" bind:value={() => draft.priority, (priority) => (draft.priority = priority as FeedbackPriority)} options={feedbackPriorities.map((value) => ({ value, label: sentence(value) }))} /></FormField>
        </div>
        <FormField id="nr-repro" label="How to reproduce"><Textarea id="nr-repro" bind:value={draft.reproduction} maxlength={32000} rows={3} /></FormField>
        <div class="grid gap-4 sm:grid-cols-2">
          <FormField id="nr-actual" label="What happened"><Textarea id="nr-actual" bind:value={draft.actual} maxlength={32000} rows={2} /></FormField>
          <FormField id="nr-expected" label="What should happen"><Textarea id="nr-expected" bind:value={draft.expected} maxlength={32000} rows={2} /></FormField>
        </div>
        <FormField id="nr-versions" label="Versions"><Input id="nr-versions" bind:value={draft.versions} maxlength={1000} placeholder="cxx 1.1.20" /></FormField>
        <FormField id="nr-probe" label="Automatic retest" hint="The server repeats this read-only request to see whether it is fixed.">
          {#snippet children({ describedBy })}<SimpleSelect id="nr-probe" aria-label="Automatic retest" class="w-full" bind:value={draft.probe} aria-describedby={describedBy} options={[{ value: "", label: "None" }, { value: "health", label: "GET /healthz" }, { value: "versions", label: "GET /versions" }]} />{/snippet}
        </FormField>
        {#if draft.probe}
          <div class="grid gap-4 sm:grid-cols-2">
            <FormField id="nr-pointer" label="JSON pointer in the answer"><Input id="nr-pointer" class="font-mono" bind:value={draft.pointer} maxlength={300} placeholder="/ok" /></FormField>
            <FormField id="nr-equals" label="Value when it is fixed" error={probeError || undefined}>
              {#snippet children({ describedBy, invalid })}<Input id="nr-equals" class="font-mono" bind:value={draft.equals} maxlength={1000} placeholder="true" aria-describedby={describedBy} aria-invalid={invalid} />{/snippet}
            </FormField>
          </div>
        {/if}
      </MoreOptions>
      {#if submission.isError}<SaveState error={submission.error} />{/if}
    </form>
    <Sheet.Footer>
      <Button type="button" variant="outline" disabled={submission.isPending} onclick={() => void cancel()}>Cancel</Button>
      <Button type="submit" form="new-report" disabled={submission.isPending}>{submission.isPending ? "Adding…" : "Add report"}</Button>
    </Sheet.Footer>
  </Sheet.Content>
</Sheet.Root>
