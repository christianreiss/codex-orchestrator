<script lang="ts">
  /**
   * The editor of a workflow (pattern "Editor"): goal first, then tasks, questions and sources as rows that
   * open for editing. Nothing is stored until it is published. A draft survives a refused or lost save.
   */
  import { tick, untrack } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import ArrowDown from "@lucide/svelte/icons/arrow-down";
  import ArrowUp from "@lucide/svelte/icons/arrow-up";
  import Check from "@lucide/svelte/icons/check";
  import Plus from "@lucide/svelte/icons/plus";
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import { ApiError } from "#lib/api/client.ts";
  import { workflowsApi, workflowKeys, type WorkflowDefinition, type WorkflowDocument } from "#lib/api/workflows.ts";
  import { DraftGuard, IconAction, MoreOptions, PageShell, SaveState, Section, StateBlock } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import EditorQuestion from "./EditorQuestion.svelte";
  import EditorSource from "./EditorSource.svelte";
  import EditorTask from "./EditorTask.svelte";
  import OpenRow from "./OpenRow.svelte";
  import WorkflowMarkdown from "./WorkflowMarkdown.svelte";
  import WorkflowVersionDiff from "./WorkflowVersionDiff.svelte";
  import { INPUT_WORDS, TASK_DONE, WORKFLOW_LIMITS, WORKFLOW_SLUG, afterWords, dropBlankLines, mapServerIssues, moveTask, newWorkflowDocument, slugFrom, validateDraft } from "./helpers";

  type Props = {
    definition?: WorkflowDefinition;
    /** Start a new workflow, from `definition` when one is copied. */
    asNew?: boolean;
    /** The last refresh of `definition` failed. */
    stale?: boolean;
    onCancel?: () => void;
  };
  let { definition, asNew = false, stale = false, onCancel }: Props = $props();

  const short = () => crypto.randomUUID().slice(0, 8);
  // The draft starts from the published text once; a refresh behind it never replaces what is being written.
  const start = untrack(() => {
    // A published goal is fixed: another outcome is another workflow.
    const revising = !!definition && !asNew;
    return { revising, document: definition ? structuredClone(definition.document) : newWorkflowDocument(), slug: revising ? definition!.slug : "", version: definition?.version ?? 0 };
  });
  const revising = start.revising;
  let document = $state<WorkflowDocument>(start.document);
  let slug = $state(start.slug);
  let expected = $state(start.version);
  let reason = $state(revising ? "" : "First version");
  let baseline = $state(JSON.stringify({ document: start.document, slug: start.slug }));
  let errors = $state<Record<string, string>>({});
  const dirty = $derived(JSON.stringify({ document, slug }) !== baseline);

  // Questions have no id of their own; these keep their rows apart, and `fresh` marks the ones added here.
  let questionIds = $state(start.document.inputs.map(short));
  const fresh = new SvelteSet<string>();
  const open = new SvelteSet<string>(start.version ? [] : [start.document.tasks[0]!.id]);
  let details = $state(false);

  const client = useQueryClient();
  let asking = $state(false);
  let request: { fingerprint: string; id: string } | null = null;
  const save = createMutation(() => ({
    // Every refusal is said below: at its field, as the newer version, or as "Not saved".
    meta: { inlineError: true },
    mutationFn: async () => {
      const fingerprint = JSON.stringify({ document, slug, reason, expected });
      if (request?.fingerprint !== fingerprint) request = { fingerprint, id: crypto.randomUUID() };
      const input = { client_request_id: request.id, document: $state.snapshot(document), reason };
      return revising ? workflowsApi.revise(definition!.workflow_id, { ...input, expected_workflow_version: expected }) : workflowsApi.create({ ...input, slug });
    },
    onSuccess: async (result) => {
      baseline = JSON.stringify({ document, slug });
      expected = result.version;
      request = null;
      asking = false;
      conflictHead = null;
      await client.invalidateQueries({ queryKey: workflowKeys.all });
      toast.success(revising ? `Version ${result.version} published` : "Workflow published");
      await tick();
      if (revising) onCancel?.();
      else await goto(resolve(`workflows/definitions/${encodeURIComponent(result.slug)}`));
    },
    onError: (error) => {
      asking = false;
      if (!(error instanceof ApiError)) return;
      if (error.status === 400) show(mapServerIssues(error.message, document));
      else if (error.code === "workflow_slug_conflict") show({ slug: "Another workflow has this address name. Choose another one." });
    },
  }));

  let conflictHead = $state<WorkflowDefinition | null>(null);
  let conflictError = $state<string | null>(null);
  const conflict = $derived(save.error instanceof ApiError && save.error.code === "workflow_version_conflict");
  const conflictDiff = $derived(conflictHead ? (Object.keys(document) as (keyof WorkflowDocument)[]).filter((key) => JSON.stringify(document[key]) !== JSON.stringify(conflictHead!.document[key])).map((field) => ({ field, before: conflictHead!.document[field], after: document[field] })) : []);
  async function compare() {
    try { conflictHead = await workflowsApi.get(definition!.workflow_id); conflictError = null; }
    catch (error) { conflictError = error instanceof Error ? error.message : "Could not load the published version."; }
  }

  /** The row a field sits in, so an error can open it. */
  function rowOf(field: string): string | undefined {
    if (field.startsWith("task-")) return field.slice(5);
    const [, kind, index] = /^(input|source)-[a-z]+-(\d+)$/.exec(field) ?? [];
    return kind === "input" ? questionIds[Number(index)] : kind === "source" ? document.knowledge[Number(index)]?.id : undefined;
  }
  function show(next: Record<string, string>) {
    errors = next;
    for (const field of Object.keys(next)) { const row = rowOf(field); if (row) open.add(row); }
    if (next.slug || next.summary || next.reason) details = true;
    if (Object.keys(next).length) void tick().then(() => window.document.getElementById("workflow-errors")?.focus());
  }
  async function focusField(field: string) {
    const row = rowOf(field);
    if (row) open.add(row);
    await tick();
    const target = window.document.getElementById(field);
    (target?.matches("input,textarea,button") ? target : (target?.querySelector<HTMLElement>("input,textarea") ?? target))?.focus();
  }
  function publish() {
    if (!slug && !revising) slug = slugFrom(document.title);
    dropBlankLines(document);
    for (const task of document.tasks) if (!task.acceptance_criteria.length) task.acceptance_criteria = [TASK_DONE];
    const next = validateDraft(document);
    if (!revising && (!WORKFLOW_SLUG.test(slug) || slug.length > 64)) next.slug = document.title.trim() ? "Start with a lowercase letter or number, then lowercase letters, numbers and hyphens, up to 64." : "The address name follows from the title.";
    if (!revising && !reason.trim()) next.reason = "Say why this version is published.";
    show(next);
    if (Object.keys(next).length) return;
    if (revising) asking = true;
    else save.mutate();
  }

  type Part = "criteria" | "tasks" | "inputs" | "knowledge";
  /** The removed row took the focus with it: the one in its place gets it, or the last one, or the button that adds one. */
  async function focusAfter(part: Part, index: number) {
    await tick();
    const root = window.document.getElementById(part);
    const rows = [...(root?.querySelectorAll<HTMLElement>("li[data-entry]") ?? [])];
    (rows[Math.min(index, rows.length - 1)]?.querySelector<HTMLElement>("button[aria-expanded], input") ?? root?.querySelector<HTMLElement>("[data-add]"))?.focus();
  }
  async function add(row: string, field: string) {
    open.add(row);
    await tick();
    window.document.getElementById(field)?.focus();
  }
  function addTask() {
    const previous = document.tasks.at(-1);
    const id = `task-${short()}`;
    document.tasks.push({ id, title: "", instructions: "", acceptance_criteria: [""], depends_on: previous ? [previous.id] : [], knowledge_ids: [] });
    void add(id, `task-title-${document.tasks.length - 1}`);
  }
  function removeTask(index: number) {
    const [gone] = document.tasks.splice(index, 1);
    for (const task of document.tasks) task.depends_on = task.depends_on.filter((other) => other !== gone!.id);
    void focusAfter("tasks", index);
  }
  async function move(index: number, delta: number) {
    document = moveTask(document, index, delta);
    await tick();
    // The button moved with its row and lost the focus: give it back, or its neighbour at the end of the list.
    const row = window.document.getElementById(`task-${document.tasks[index + delta]!.id}`);
    const wanted = row?.querySelector<HTMLButtonElement>(`[data-move="${delta}"] button`);
    (wanted?.disabled ? row?.querySelector<HTMLButtonElement>(`[data-move="${-delta}"] button`) : wanted)?.focus();
  }
  function addQuestion() {
    const id = short();
    fresh.add(id);
    questionIds.push(id);
    document.inputs.push({ key: "", label: "", type: "string", required: false });
    void add(id, `input-label-${document.inputs.length - 1}`);
  }
  function removeQuestion(index: number) { document.inputs.splice(index, 1); questionIds.splice(index, 1); void focusAfter("inputs", index); }
  function addSource() {
    const id = `knowledge-${short()}`;
    document.knowledge.push({ id, title: "", inline: "" });
    void add(id, `source-title-${document.knowledge.length - 1}`);
  }
  function removeSource(index: number) {
    const [gone] = document.knowledge.splice(index, 1);
    for (const task of document.tasks) task.knowledge_ids = task.knowledge_ids.filter((entry) => entry !== gone!.id);
    void focusAfter("knowledge", index);
  }
  async function addCriterion() {
    document.goal.success_criteria.push({ id: `criterion-${short()}`, text: "" });
    await tick();
    window.document.getElementById(`criterion-${document.goal.success_criteria.length - 1}`)?.focus();
  }
  function removeCriterion(index: number) { document.goal.success_criteria.splice(index, 1); void focusAfter("criteria", index); }
  const toggleRow = (id: string) => (next: boolean) => { if (next) open.add(id); else open.delete(id); };
</script>

{#snippet adder(label: string, onclick: () => void, full: boolean)}
  <Button type="button" variant="ghost" size="sm" data-add class="-ml-2.5 mt-1 text-muted-foreground hover:text-foreground" disabled={full} title={full ? "This workflow holds no more of them" : undefined} {onclick}><Plus class="h-4 w-4" aria-hidden="true" />{label}</Button>
{/snippet}
{#snippet flag(bad: boolean)}{#if bad}<span class="mt-[0.4375rem] h-2 w-2 shrink-0 rounded-full bg-destructive" role="img" aria-label="Has an error"></span>{/if}{/snippet}

<DraftGuard {dirty} />
<PageShell title={revising ? definition!.document.title : "New workflow"} description={revising ? `Publishing makes this version ${expected + 1}.` : undefined} width="narrow" inlineActions>
  {#snippet actions()}
    <span class="max-sm:hidden">{#if !save.error}<SaveState pending={save.isPending} {dirty} />{/if}</span>
    {#if onCancel}<Button type="button" variant="outline" onclick={onCancel}>Cancel</Button>{/if}
    <Button type="submit" form="workflow-editor" disabled={save.isPending || (revising && !dirty)}>{save.isPending ? "Publishing…" : "Publish"}</Button>
  {/snippet}

  {#if stale}<StateBlock state="stale" message="Could not refresh this workflow." description="Your draft is not affected." />{/if}
  <form id="workflow-editor" class="space-y-9" novalidate onsubmit={(event) => { event.preventDefault(); publish(); }}>
    {#if Object.keys(errors).length}
      <div id="workflow-errors" tabindex="-1" role="alert" class="rounded-lg bg-destructive-muted px-4 py-3 text-body text-destructive-muted-foreground outline-hidden focus-visible:ring-2 focus-visible:ring-ring">
        <p class="font-medium">Correct this before publishing</p>
        <ul class="mt-1 space-y-0.5 text-body-sm">{#each Object.entries(errors) as [field, error] (field)}<li><a class="underline underline-offset-2" href={`#${field}`} onclick={(event) => { event.preventDefault(); void focusField(field); }}>{error}</a></li>{/each}</ul>
      </div>
    {/if}
    {#if save.error && !Object.keys(errors).length}<SaveState error={save.error} />{/if}
    {#if conflict}
      <section class="space-y-4 rounded-lg bg-muted px-4 py-3" aria-label="Newer published version">
        {#if !conflictHead}
          <Button type="button" variant="outline" size="sm" onclick={compare}>Compare with the published version</Button>
          {#if conflictError}<p role="alert" class="text-body-sm text-destructive">{conflictError}</p>{/if}
        {:else}
          <WorkflowVersionDiff diff={conflictDiff} beforeLabel={`Published, version ${conflictHead.version}`} afterLabel="Your draft" />
          <Button type="button" variant="outline" size="sm" onclick={() => { expected = conflictHead!.version; conflictHead = null; save.reset(); }}>Keep my draft for version {conflictHead.version + 1}</Button>
        {/if}
      </section>
    {/if}

    <fieldset disabled={save.isPending} class="min-w-0 space-y-9">
      <div class="space-y-5">
        <FormField id="title" label="Title" required error={errors.title}>{#snippet children(field)}<Input id="title" aria-invalid={field.invalid} aria-describedby={field.describedBy} bind:value={document.title} />{/snippet}</FormField>
        {#if revising}
          <div>
            <h2 class="text-body font-medium">Goal</h2>
            <div class="mt-1"><WorkflowMarkdown text={document.goal.statement} /></div>
            <ul class="mt-2 space-y-1" aria-label="Success criteria">{#each document.goal.success_criteria as criterion (criterion.id)}<li class="flex items-start gap-2.5"><Check class="mt-1 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" /><span class="min-w-0">{criterion.text}</span></li>{/each}</ul>
            <p class="mt-2 text-body-sm text-muted-foreground">The goal is fixed. For another one, <a class="link" href={resolve(`workflows/new?from=${encodeURIComponent(definition!.slug)}`)}>copy this as a new workflow</a>.</p>
          </div>
        {:else}
          <FormField id="goal" label="Goal" required error={errors.goal}>{#snippet children(field)}<Textarea id="goal" rows={2} class="min-h-16 resize-y [field-sizing:content] max-h-96" aria-invalid={field.invalid} aria-describedby={field.describedBy} bind:value={document.goal.statement} />{/snippet}</FormField>
          <div id="criteria" role="group" aria-label="Reached when">
            <p class="mb-1.5 text-body font-medium">Reached when <span class="ml-0.5 text-destructive" aria-hidden="true">*</span></p>
            <ul class="space-y-2">
              {#each document.goal.success_criteria as criterion, i (criterion.id)}
                <li class="flex items-center gap-1" data-entry>
                  <Input id={`criterion-${i}`} aria-label={`Success criterion ${i + 1}`} placeholder={i ? undefined : "Both builds have the same hash"} bind:value={criterion.text} aria-invalid={errors.criteria && !criterion.text.trim() ? true : undefined} aria-describedby={errors.criteria ? "criteria-error" : undefined} />
                  {#if document.goal.success_criteria.length > 1}<span class="row-actions"><IconAction label={`Remove success criterion ${i + 1}`} onclick={() => removeCriterion(i)}><Trash2 aria-hidden="true" /></IconAction></span>{/if}
                </li>
              {/each}
            </ul>
            {#if errors.criteria}<p id="criteria-error" class="mt-1.5 text-body-sm text-destructive">{errors.criteria}</p>{/if}
            {@render adder("Add criterion", addCriterion, document.goal.success_criteria.length >= WORKFLOW_LIMITS.criteria)}
          </div>
        {/if}
        <MoreOptions bind:open={details} summary={revising ? (document.summary ? "summary" : "no summary") : slug || slugFrom(document.title) || "summary, address name"}>
          <FormField id="summary" label="Summary" error={errors.summary}>{#snippet children(field)}<Textarea id="summary" rows={2} class="min-h-16" aria-invalid={field.invalid} aria-describedby={field.describedBy} bind:value={document.summary} />{/snippet}</FormField>
          {#if !revising}
            <FormField id="slug" label="Address name" hint="Permanent. Agents and links use it." error={errors.slug}>{#snippet children(field)}<Input id="slug" class="max-w-md font-mono" placeholder={slugFrom(document.title)} aria-invalid={field.invalid} aria-describedby={field.describedBy} bind:value={slug} />{/snippet}</FormField>
            <FormField id="reason" label="Change reason" error={errors.reason}>{#snippet children(field)}<Input id="reason" aria-invalid={field.invalid} aria-describedby={field.describedBy} bind:value={reason} />{/snippet}</FormField>
          {/if}
        </MoreOptions>
      </div>

      <Section title="Tasks" id="tasks">
        {#if errors.tasks}<p id="tasks-error" class="mb-2 text-body-sm text-destructive">{errors.tasks}</p>{/if}
        <ol class="divide-y" aria-label="Tasks">
          {#each document.tasks as task, i (task.id)}
            <li class="py-1" aria-label={`Task ${i + 1}`} data-entry>
              <OpenRow id={`task-${task.id}`} title={task.title || "Untitled task"} muted={!task.title} bind:open={() => open.has(task.id), toggleRow(task.id)}>
                {#snippet leading()}<span class="w-5 shrink-0 text-body tabular-nums text-muted-foreground">{i + 1}</span>{@render flag(!!errors[`task-${task.id}`])}{/snippet}
                {#snippet meta()}{afterWords(document.tasks, i)}{/snippet}
                {#snippet actions()}{#if document.tasks.length > 1}
                  <span data-move="-1"><IconAction label={`Move task ${i + 1} up`} disabled={i === 0} onclick={() => void move(i, -1)}><ArrowUp aria-hidden="true" /></IconAction></span>
                  <span data-move="1"><IconAction label={`Move task ${i + 1} down`} disabled={i === document.tasks.length - 1} onclick={() => void move(i, 1)}><ArrowDown aria-hidden="true" /></IconAction></span>
                  <IconAction label={`Remove task ${i + 1}`} onclick={() => removeTask(i)}><Trash2 aria-hidden="true" /></IconAction>
                {/if}{/snippet}
                <div class="pl-[1.875rem]"><EditorTask bind:task={document.tasks[i]!} index={i} {document} error={errors[`task-${task.id}`]} /></div>
              </OpenRow>
            </li>
          {/each}
        </ol>
        {@render adder("Add task", addTask, document.tasks.length >= WORKFLOW_LIMITS.tasks)}
      </Section>

      <Section title="Asked before a run" id="inputs">
        {#if errors.inputs}<p class="mb-2 text-body-sm text-destructive">{errors.inputs}</p>{/if}
        <ul class="divide-y" aria-label="Questions">
          {#each document.inputs as input, i (questionIds[i])}
            {@const id = questionIds[i]!}
            <li class="py-1" aria-label={`Question ${i + 1}`} data-entry>
              <OpenRow title={input.label || "Untitled question"} muted={!input.label} bind:open={() => open.has(id), toggleRow(id)}>
                {#snippet leading()}{@render flag(["key", "label", "options", "default"].some((field) => errors[`input-${field}-${i}`]))}{/snippet}
                {#snippet meta()}{INPUT_WORDS[input.type]}{input.required ? "" : ", optional"}{/snippet}
                {#snippet actions()}<IconAction label={`Remove question ${i + 1}`} onclick={() => removeQuestion(i)}><Trash2 aria-hidden="true" /></IconAction>{/snippet}
                <EditorQuestion bind:question={document.inputs[i]!} index={i} {errors} fresh={fresh.has(id)} />
              </OpenRow>
            </li>
          {/each}
        </ul>
        {@render adder("Add question", addQuestion, document.inputs.length >= WORKFLOW_LIMITS.inputs)}
      </Section>

      <Section title="Knowledge" id="knowledge">
        {#if errors.knowledge}<p class="mb-2 text-body-sm text-destructive">{errors.knowledge}</p>{/if}
        <ul class="divide-y" aria-label="Sources">
          {#each document.knowledge as source, i (source.id)}
            <li class="py-1" aria-label={`Source ${i + 1}`} data-entry>
              <OpenRow title={source.title || "Untitled source"} muted={!source.title} bind:open={() => open.has(source.id), toggleRow(source.id)}>
                {#snippet leading()}{@render flag(["title", "uri", "applicability"].some((field) => errors[`source-${field}-${i}`]))}{/snippet}
                {#snippet meta()}{source.reference ? source.reference.uri || "Address" : "Notes"}{/snippet}
                {#snippet actions()}<IconAction label={`Remove source ${i + 1}`} onclick={() => removeSource(i)}><Trash2 aria-hidden="true" /></IconAction>{/snippet}
                <EditorSource bind:source={document.knowledge[i]!} index={i} {errors} />
              </OpenRow>
            </li>
          {/each}
        </ul>
        {@render adder("Add source", addSource, document.knowledge.length >= WORKFLOW_LIMITS.knowledge)}
      </Section>
    </fieldset>
  </form>

  <ConfirmDialog bind:open={asking} title={`Publish version ${expected + 1}?`} description="New runs use it from now on." confirmLabel="Publish" busyLabel="Publishing…" busy={save.isPending} confirmDisabled={!reason.trim()} onConfirm={() => save.mutate()}>
    <FormField id="publish-reason" label="What changed?" required><Textarea id="publish-reason" rows={2} class="min-h-16" bind:value={reason} /></FormField>
  </ConfirmDialog>
</PageShell>
