<script lang="ts">
  /** A subagent, command or reply style for Claude Code: its text, and beside it what goes into the head of its file. */
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import type { ArtifactView } from "#lib/api/types.ts";
  import { Fact, Facts, PageShell, StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { ModelSelect } from "#lib/components/ui/model-select/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { CLAUDE_MODELS, INHERIT_MODEL, SUBAGENT_COLORS } from "#lib/constants/models.ts";
  import DocumentFrame from "./DocumentFrame.svelte";
  import { isStaleSave } from "./arrival";
  import { artifactFields, readArtifact, type ArtifactDraft } from "./artifact-draft";
  import { DocumentDraft } from "./document-draft.svelte";
  import { splitTools, writeHead } from "./frontmatter";
  import { ARTIFACT_APIS, DOC_LISTS, capitalized, libraryListHref, type ArtifactTypeId } from "./library-types";

  let { type, slug }: { type: ArtifactTypeId; slug: string } = $props();

  const qc = useQueryClient();
  const cfg = $derived(ARTIFACT_APIS[type]);
  const singular = $derived(DOC_LISTS[type].singular);
  const refresh = () => void qc.invalidateQueries({ queryKey: [...cfg.keys.all] });
  const query = createQuery<ArtifactView>(() => ({ queryKey: cfg.keys.detail(slug), queryFn: () => cfg.api.get(slug) }));

  const doc: DocumentDraft<ArtifactDraft> = new DocumentDraft(
    { body: "", description: "", model: "", color: "", tools: "", argumentHint: "" },
    () => query.data,
    (data: ArtifactView) => ({ value: readArtifact(type, data), revision: data.revision }),
    () => save.isPending || query.isFetching,
  );
  const draft = $derived(doc.draft);

  const tools = $derived(splitTools(draft.tools));
  const hasModel = $derived(type !== "output-styles");
  const hasTools = $derived(type === "subagents" || type === "commands");
  const head = $derived(
    type === "subagents" ? writeHead({ name: slug, description: draft.description, model: draft.model, color: draft.color, tools })
      : type === "commands" ? writeHead({ description: draft.description, "argument-hint": draft.argumentHint, model: draft.model, "allowed-tools": tools })
        : writeHead({ name: slug, description: draft.description }),
  );
  const modelLabel = $derived(CLAUDE_MODELS.find((entry) => entry.value === (draft.model || INHERIT_MODEL))?.label ?? draft.model);

  const save = createMutation(() => ({
    mutationFn: async () => {
      const sent = $state.snapshot(doc.draft);
      const { revision } = await cfg.api.store({ slug, ...artifactFields(type, sent, doc.base?.value ?? sent), expected_revision: doc.base?.revision });
      return { sent, revision };
    },
    meta: { inlineError: true },
    onSuccess: ({ sent, revision }) => { doc.saved(sent, revision); refresh(); },
    onError: async (error) => { if (isStaleSave(error)) await query.refetch(); },
  }));
  const restore = createMutation(() => ({ mutationFn: () => DOC_LISTS[type].restore(slug), onSuccess: refresh }));
  const remove = createMutation(() => ({
    mutationFn: () => cfg.api.delete(slug),
    onSuccess: () => {
      toast.success(`${capitalized(singular)} "${slug}" deleted`);
      doc.undo();
      refresh();
      void goto(resolve(libraryListHref(type).slice(1)));
    },
  }));
</script>

{#if !doc.base && query.isError}
  <PageShell title={slug}><StateBlock state="error" cause={query.error} message={`Could not load this ${singular}: ${query.error.message}`} onRetry={() => void query.refetch()} /></PageShell>
{:else if !doc.base}
  <PageShell title={slug}><StateBlock state="loading" message="Loading the {singular}" rows={8} tail={false} /></PageShell>
{:else}
  <DocumentFrame
    {singular} {doc} {query} {save}
    title={query.data?.display_name || slug}
    bind:text={draft.body}
    textId="artifact-body"
    textLabel="{capitalized(singular)} body"
    placeholder="What should it do? Write it in Markdown."
    {head}
    deletedAt={query.data?.deleted_at}
    onRestore={() => restore.mutate()} restoring={restore.isPending}
    onDelete={() => remove.mutate()} deleting={remove.isPending}
  >
    {#snippet details({ editable })}
      <div role="group" aria-label="{capitalized(singular)} controls" class="space-y-6">
        {#if editable}
          <div class="space-y-4">
            <FormField id="fm-description" label="Purpose" required={type !== "output-styles"} hint={type === "subagents" ? "Claude picks a subagent by this." : undefined}>
              {#snippet children({ describedBy, invalid })}<Textarea id="fm-description" aria-describedby={describedBy} aria-invalid={invalid} class="field-sizing-content max-h-60 min-h-20 resize-none text-body" bind:value={draft.description} />{/snippet}
            </FormField>
            {#if type === "commands"}
              <FormField id="fm-argument-hint" label="Argument hint"><Input id="fm-argument-hint" bind:value={draft.argumentHint} placeholder="[pr-number]" /></FormField>
            {/if}
            {#if hasTools}
              <FormField id="fm-tools" label={type === "commands" ? "Allowed tools" : "Tools"} hint={type === "commands" ? "Used without asking. Separate with commas." : "Separate with commas. Empty means all."}>
                {#snippet children({ describedBy })}<Textarea id="fm-tools" aria-describedby={describedBy} rows={1} class="field-sizing-content max-h-40 min-h-9 pointer-coarse:min-h-11 resize-none py-1.5 font-mono text-body-sm" spellcheck="false" placeholder="Read, Grep, Bash(git diff:*)" bind:value={draft.tools} />{/snippet}
              </FormField>
            {/if}
            {#if hasModel}
              <FormField id="fm-model" label="Model"><ModelSelect id="fm-model" class="w-full" bind:value={() => draft.model || INHERIT_MODEL, (model) => (draft.model = model === INHERIT_MODEL ? "" : model)} options={CLAUDE_MODELS} label="Model" placeholder="Inherit" fallback={INHERIT_MODEL} /></FormField>
            {/if}
            {#if type === "subagents"}
              <FormField id="fm-color" label="Color"><SimpleSelect id="fm-color" class="w-full justify-between" bind:value={draft.color} options={[{ value: "", label: "None" }, ...SUBAGENT_COLORS.map((color) => ({ value: color, label: capitalized(color) }))]} /></FormField>
            {/if}
          </div>
        {/if}
        <Facts label="About this {singular}" class="[&>div]:grid-cols-[6.5rem_minmax(0,1fr)]">
          {#if !editable}
            {#if draft.description}<Fact label="Purpose" value={draft.description} />{/if}
            {#if draft.argumentHint}<Fact label="Argument hint" value={draft.argumentHint} mono />{/if}
            {#if hasTools}<Fact label={type === "commands" ? "Allowed tools" : "Tools"} value={tools.length ? draft.tools : type === "commands" ? "None" : "Every tool"} mono={tools.length > 0} />{/if}
            {#if hasModel}<Fact label="Model" value={modelLabel} />{/if}
            {#if draft.color}<Fact label="Color" value={capitalized(draft.color)} />{/if}
          {/if}
          <Fact label="Changed"><Timestamp value={query.data?.updated_at} /></Fact>
          {#if query.data?.sha256}<Fact label="Checksum"><span class="font-mono text-body-sm" title={query.data.sha256}>{query.data.sha256.slice(0, 12)}…</span></Fact>{/if}
        </Facts>
      </div>
    {/snippet}
  </DocumentFrame>
{/if}
