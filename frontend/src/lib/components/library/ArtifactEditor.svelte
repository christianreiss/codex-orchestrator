<script lang="ts">
  /** A subagent, command or reply style for Claude Code: its text, and beside it what goes into the head of its file. */
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import type { ArtifactStorePayload, ArtifactView } from "#lib/api/types.ts";
  import { Fact, Facts, PageShell, StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { ModelSelect } from "#lib/components/ui/model-select/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { CLAUDE_MODELS, INHERIT_MODEL, SUBAGENT_COLORS } from "#lib/constants/models.ts";
  import { asString, asStringArray } from "#lib/utils/artifact.ts";
  import DocumentFrame from "./DocumentFrame.svelte";
  import { splitTools, writeHead } from "./frontmatter";
  import { ARTIFACT_APIS, DOC_LISTS, capitalized, libraryListHref, type ArtifactTypeId } from "./library-types";

  let { type, slug }: { type: ArtifactTypeId; slug: string } = $props();

  const qc = useQueryClient();
  const cfg = $derived(ARTIFACT_APIS[type]);
  const singular = $derived(DOC_LISTS[type].singular);
  const refresh = () => void qc.invalidateQueries({ queryKey: [...cfg.keys.all] });
  const query = createQuery<ArtifactView>(() => ({ queryKey: cfg.keys.detail(slug), queryFn: () => cfg.api.get(slug) }));

  type Draft = { body: string; description: string; model: string; color: string; tools: string; argumentHint: string };
  let draft = $state<Draft>({ body: "", description: "", model: INHERIT_MODEL, color: "", tools: "", argumentHint: "" });
  let stored = $state<Draft | null>(null);
  const dirty = $derived(!!stored && JSON.stringify(draft) !== JSON.stringify(stored));

  // Once: a refresh behind the editor never replaces what is being written.
  $effect(() => {
    const data = query.data;
    if (!data || stored) return;
    draft = {
      body: data.body ?? "",
      description: data.description ?? "",
      model: data.model || INHERIT_MODEL,
      color: asString(data.frontmatter?.color),
      tools: asStringArray(type === "commands" ? data.frontmatter?.allowed_tools : data.frontmatter?.tools).join(", "),
      argumentHint: asString(data.frontmatter?.argument_hint),
    };
    stored = $state.snapshot(draft);
  });

  const tools = $derived(splitTools(draft.tools));
  const model = $derived(draft.model === INHERIT_MODEL ? undefined : draft.model);
  const hasModel = $derived(type !== "output-styles");
  const hasTools = $derived(type === "subagents" || type === "commands");
  const head = $derived(
    type === "subagents" ? writeHead({ name: slug, description: draft.description, model, color: draft.color, tools })
      : type === "commands" ? writeHead({ description: draft.description, "argument-hint": draft.argumentHint, model, "allowed-tools": tools })
        : writeHead({ name: slug, description: draft.description }),
  );
  const modelLabel = $derived(CLAUDE_MODELS.find((entry) => entry.value === draft.model)?.label ?? draft.model);

  // Storing a deleted slug revives it, so restoring is a save as well.
  const save = createMutation(() => ({
    mutationFn: async () => {
      const sent = $state.snapshot(draft);
      const payload: ArtifactStorePayload = { slug, description: sent.description };
      if (hasModel) payload.model = model;
      if (type === "subagents") Object.assign(payload, { color: sent.color || undefined, tools });
      if (type === "commands") Object.assign(payload, { argument_hint: sent.argumentHint || undefined, allowed_tools: tools });
      payload.body = sent.body;
      await cfg.api.store(payload);
      return sent;
    },
    onSuccess: (sent) => { stored = sent; refresh(); },
  }));
  const remove = createMutation(() => ({
    mutationFn: () => cfg.api.delete(slug),
    onSuccess: () => {
      toast.success(`${capitalized(singular)} "${slug}" deleted`);
      stored = $state.snapshot(draft);
      refresh();
      void goto(resolve(libraryListHref(type).slice(1)));
    },
  }));
</script>

{#if query.isLoading || (query.data && !stored)}
  <PageShell title={slug}><StateBlock state="loading" message="Loading the {singular}" rows={8} /></PageShell>
{:else if query.isError}
  <PageShell title={slug}><StateBlock state="error" cause={query.error} message={`Could not load this ${singular}: ${query.error.message}`} onRetry={() => void query.refetch()} /></PageShell>
{:else}
  <DocumentFrame
    {singular}
    title={query.data?.display_name || slug}
    bind:text={draft.body}
    textId="artifact-body"
    textLabel="{capitalized(singular)} body"
    {head}
    deletedAt={query.data?.deleted_at}
    {dirty} pending={save.isPending} saved={save.isSuccess} error={save.error}
    onSave={() => save.mutate()}
    onUndo={() => { if (stored) draft = $state.snapshot(stored); }}
    onRestore={() => save.mutate()} restoring={save.isPending}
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
              <FormField id="fm-model" label="Model"><ModelSelect id="fm-model" class="w-full" bind:value={draft.model} options={CLAUDE_MODELS} label="Model" placeholder="Inherit" fallback={INHERIT_MODEL} /></FormField>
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
