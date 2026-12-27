<script lang="ts">
  /** The answers one run needs: its name, the workflow's questions and, once it is prepared, questions that came up. */
  import type { Snippet } from "svelte";
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import Plus from "@lucide/svelte/icons/plus";
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import { workflowsApi, workflowRunKeys, type WorkflowDefinition, type WorkflowRun, type WorkflowQuestion } from "#lib/api/workflows.ts";
  import { ApiError } from "#lib/api/client.ts";
  import { DraftGuard, Fact, Facts, IconAction, SaveState } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import * as Select from "#lib/components/ui/select/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { focusInvalid } from "#lib/utils/first-focus.ts";
  import { answerWords } from "./helpers";

  type Props = {
    definition: WorkflowDefinition;
    run?: WorkflowRun;
    allowed?: boolean;
    dirty?: boolean;
    errors?: Record<string, string>;
    /** Fields that are not answers, above the buttons; their input must not bubble, or it counts as an answer. */
    more?: Snippet;
    /** The step after saving, beside the save button. */
    next?: Snippet;
    /** Leaves the sheet a new run is prepared in. */
    onCancel?: () => void;
  };
  let { definition, run, allowed = false, dirty = $bindable(false), errors = {}, more, next, onCancel }: Props = $props();

  type Value = string | number | boolean;
  let title = $state("");
  let inputs = $state<Record<string, Value>>({});
  let questions = $state<WorkflowQuestion[]>([]);
  let expected = $state(0);
  let initialized = $state(false);
  let saved = $state(false);
  let request: { fingerprint: string; id: string } | null = null;
  let conflictHead = $state<WorkflowRun | null>(null);
  let conflictError = $state("");

  $effect(() => {
    if (initialized && (dirty || expected === (run?.version ?? 0))) return;
    inputs = {};
    questions = structuredClone(run?.preparation?.questions ?? []);
    expected = run?.version ?? 0;
    title = run?.title ?? definition.document.title;
    for (const input of definition.document.inputs) {
      const value = run?.inputs[input.key] ?? input.default;
      if (["string", "number", "boolean"].includes(typeof value)) inputs[input.key] = value as Value;
    }
    initialized = true;
    // These are the server's answers, whatever a form in this place held before.
    dirty = false;
  });

  const client = useQueryClient();
  /** The run is past its questions: saving withdraws the summary or its confirmation. */
  const withdraws = $derived(!!run?.preparation && run.preparation.phase !== "clarifying");
  const save = createMutation(() => ({
    mutationFn: () => {
      const fingerprint = JSON.stringify({ title, inputs, questions, expected });
      if (request?.fingerprint !== fingerprint) request = { fingerprint, id: crypto.randomUUID() };
      if (run) return workflowsApi.control(run.run_id, { client_request_id: request.id, expected_run_version: expected, action: "configure", title, inputs, ...(run.preparation ? { questions } : {}) });
      return workflowsApi.prepare({ client_request_id: request.id, workflow_id: definition.workflow_id, version: definition.version, title, inputs });
    },
    onSuccess: async (result) => {
      dirty = false;
      saved = true;
      request = null;
      conflictHead = null;
      await client.invalidateQueries({ queryKey: workflowRunKeys.all });
      if (!run) await goto(resolve(`workflows/runs/${result.run_id}`));
    },
  }));
  const locked = $derived(!allowed || save.isPending);
  const conflict = $derived(!!run && save.error instanceof ApiError && save.error.status === 409);

  async function loadComparison() {
    try { conflictHead = await workflowsApi.report(run!.run_id); conflictError = ""; }
    catch (error) { conflictError = error instanceof Error ? error.message : "Could not load the saved answers."; }
  }
  function set(key: string, value: Value | undefined) {
    if (value === undefined) delete inputs[key];
    else inputs[key] = value;
    dirty = true;
  }
  /** Sent without a name: the field says so until it has one. */
  let asked = $state(false);
  const nameless = $derived(asked && !title.trim() ? "Give the run a name." : undefined);
  function submit(event: SubmitEvent) {
    event.preventDefault();
    asked = true;
    if (!title.trim()) void focusInvalid(event.currentTarget as HTMLFormElement);
    else if (!(run && !dirty)) save.mutate();
  }
  const GROW = "max-h-80 resize-none text-body leading-normal [field-sizing:content]";
</script>

<DraftGuard {dirty} />
<form class={run ? "max-w-2xl space-y-5" : "flex flex-1 flex-col gap-5"} novalidate oninput={() => (dirty = true)} onsubmit={submit}>
  <fieldset disabled={locked} class="min-w-0 space-y-5" aria-label="Answers for this run">
    <FormField id="run-title" label="Run name" required error={nameless}>{#snippet children(field)}<Input id="run-title" bind:value={title} required aria-invalid={field.invalid} aria-describedby={field.describedBy} />{/snippet}</FormField>
    {#each definition.document.inputs as input (input.key)}
      {@const id = `run-input-${input.key}`}
      <FormField {id} label={input.label} required={input.required} error={errors[id]} hint={input.description}>
        {#snippet children(field)}
          {#if input.type === "boolean" || input.type === "enum"}
            {@const options = input.type === "boolean" ? [{ value: "true", label: "Yes" }, { value: "false", label: "No" }] : (input.options ?? []).map((option) => ({ value: option, label: option }))}
            <Select.Root type="single" disabled={locked} value={inputs[input.key] === undefined ? "" : String(inputs[input.key])} onValueChange={(value) => set(input.key, !value ? undefined : input.type === "boolean" ? value === "true" : value)}>
              <Select.Trigger {id} class="max-w-xs" aria-required={input.required} aria-invalid={field.invalid} aria-describedby={field.describedBy}><span class="truncate">{inputs[input.key] === undefined ? "Choose…" : answerWords(inputs[input.key])}</span></Select.Trigger>
              <Select.Content>
                <Select.Item value="" label="Not set">Not set</Select.Item>
                {#each options as option (option.value)}<Select.Item value={option.value} label={option.label}>{option.label}</Select.Item>{/each}
              </Select.Content>
            </Select.Root>
          {:else if input.type === "number"}
            <Input {id} type="number" class="max-w-32" aria-required={input.required} value={String(inputs[input.key] ?? "")} aria-invalid={field.invalid} aria-describedby={field.describedBy} oninput={(event) => set(input.key, event.currentTarget.value === "" ? undefined : Number(event.currentTarget.value))} />
          {:else}
            <Textarea {id} rows={1} class="min-h-9 pointer-coarse:min-h-11 {GROW}" aria-required={input.required} value={String(inputs[input.key] ?? "")} aria-invalid={field.invalid} aria-describedby={field.describedBy} oninput={(event) => set(input.key, event.currentTarget.value || undefined)} />
          {/if}
        {/snippet}
      </FormField>
    {/each}
    {#if run?.preparation}
      {#each questions as question, i (question.id)}
        <div class="space-y-2" role="group" aria-label={`Additional question ${i + 1}`} data-row>
          <div class="flex items-end gap-2">
            <FormField id={`followup-question-${question.id}`} label={`Additional question ${i + 1}`} class="flex-1"><Textarea id={`followup-question-${question.id}`} rows={1} class="min-h-9 pointer-coarse:min-h-11 {GROW}" bind:value={question.question} /></FormField>
            <IconAction label={`Remove question ${i + 1}`} onclick={() => { questions = questions.filter((entry) => entry.id !== question.id); dirty = true; }}><Trash2 aria-hidden="true" /></IconAction>
          </div>
          <FormField id={`followup-answer-${question.id}`} label={`Answer ${i + 1}`} error={errors[`followup-answer-${question.id}`]}>
            {#snippet children(field)}<Textarea id={`followup-answer-${question.id}`} rows={1} class="min-h-9 pointer-coarse:min-h-11 {GROW}" aria-invalid={field.invalid} aria-describedby={field.describedBy} bind:value={question.answer} />{/snippet}
          </FormField>
        </div>
      {/each}
      <Button type="button" variant="ghost" size="sm" class="-ml-2.5" disabled={questions.length >= 64} onclick={() => { questions = [...questions, { id: `question-${crypto.randomUUID()}`, question: "", answer: "" }]; dirty = true; }}><Plus class="h-4 w-4" aria-hidden="true" />Add a question</Button>
    {/if}
  </fieldset>

  {#if save.error}<SaveState error={save.error} />{/if}
  {#if conflict}
    <div class="space-y-3 rounded-lg bg-muted px-4 py-3">
      {#if !conflictHead}
        <p class="text-body">Somebody saved other answers meanwhile. Yours are still here.</p>
        <Button type="button" variant="outline" size="sm" onclick={loadComparison}>Show the saved answers</Button>
        {#if conflictError}<p role="alert" class="text-body-sm text-destructive">{conflictError}</p>{/if}
      {:else}
        <Facts label="Saved answers">
          <Fact label="Run name" value={conflictHead.title} />
          {#each definition.document.inputs as input (input.key)}<Fact label={input.label}><span class="whitespace-pre-wrap">{answerWords(conflictHead.inputs[input.key])}</span></Fact>{/each}
          {#each conflictHead.preparation?.questions ?? [] as question (question.id)}<Fact label={question.question}><span class="whitespace-pre-wrap">{answerWords(question.answer)}</span></Fact>{/each}
        </Facts>
        {#if conflictHead.status === "pending"}<Button type="button" variant="outline" size="sm" onclick={() => { expected = conflictHead!.version; request = null; conflictHead = null; save.reset(); }}>Keep my answers</Button>
        {:else}<p class="text-body-sm">This run has started. Its answers can no longer change.</p>{/if}
      {/if}
    </div>
  {/if}
  {@render more?.()}
  {#if run}
    <!-- Saving always reopens the questions on the server, so an unchanged form has nothing to save. -->
    <div class="flex flex-wrap items-center gap-3">
      <Button type="submit" variant={dirty ? "default" : "outline"} disabled={locked || !dirty}>Save answers</Button>
      {@render next?.()}
      {#if !save.error}<SaveState pending={save.isPending} {dirty} {saved} />{/if}
      {#if withdraws}<p class="text-body-sm text-muted-foreground">Saving withdraws the summary; you confirm it again.</p>{/if}
    </div>
  {:else}
    <Sheet.Footer>
      {#if onCancel}<Button type="button" variant="outline" disabled={save.isPending} onclick={onCancel}>Cancel</Button>{/if}
      <Button type="submit" disabled={locked}>{save.isPending ? "Preparing…" : "Prepare run"}</Button>
    </Sheet.Footer>
  {/if}
</form>
