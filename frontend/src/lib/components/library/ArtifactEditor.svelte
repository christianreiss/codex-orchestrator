<script lang="ts">
  /**
   * The document editor for the three Claude-native types (subagents, commands,
   * reply styles). Body first, front matter in the collapsed Settings, delete
   * last. Fields differ per type; everything else is shared.
   */
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { toast } from "svelte-sonner";
  import RotateCcw from "@lucide/svelte/icons/rotate-ccw";
  import Save from "@lucide/svelte/icons/save";
  import ArrowLeft from "@lucide/svelte/icons/arrow-left";
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import { authStore } from "#lib/stores/auth.ts";
  import { ApiError } from "#lib/api/client.ts";
  import type { ArtifactStorePayload, ArtifactView } from "#lib/api/types.ts";
  import { CLAUDE_MODELS, INHERIT_MODEL, SUBAGENT_COLORS } from "#lib/constants/models.ts";
  import { asString, asStringArray } from "#lib/utils/artifact.ts";
  import { DocumentEditor, PageShell, StateBlock } from "#lib/components/page/index.ts";
  import { Badge } from "#lib/components/ui/badge/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { ModelSelect } from "#lib/components/ui/model-select/index.ts";
  import * as Select from "#lib/components/ui/select/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import RepeatableList from "#lib/components/authoring/RepeatableList.svelte";
  import MdPreview from "#lib/components/authoring/MdPreview.svelte";
  import { ARTIFACT_APIS, DOC_LISTS, deleteConsequence, libraryListHref, type ArtifactTypeId } from "./library-types";

  let { type, slug }: { type: ArtifactTypeId; slug: string } = $props();

  const qc = useQueryClient();
  const cfg = $derived(ARTIFACT_APIS[type]);
  const singular = $derived(DOC_LISTS[type].singular);
  const listHref = $derived(resolve(libraryListHref(type).slice(1)));

  const query = createQuery<ArtifactView>(
    () => ({ queryKey: cfg.keys.detail(slug), queryFn: () => cfg.api.get(slug) }),
  );

  let markdown = $state("");
  let description = $state("");
  let model = $state(INHERIT_MODEL);
  let color = $state("");
  let tools = $state<string[]>([]);
  let argumentHint = $state("");
  let serverSha = $state<string | null>(null);
  let hydrated = $state(false);
  let baseline = $state("");
  let submitted = "";
  const draft = $derived(JSON.stringify([markdown, description, model, color, tools, argumentHint]));
  const dirty = $derived(hydrated && draft !== baseline);

  $effect(() => {
    const data = query.data;
    if (!data || hydrated) return;
    markdown = data.body ?? "";
    description = data.description ?? "";
    model = data.model || INHERIT_MODEL;
    color = asString(data.frontmatter?.color);
    tools = asStringArray(type === "commands" ? data.frontmatter?.allowed_tools : data.frontmatter?.tools);
    argumentHint = asString(data.frontmatter?.argument_hint);
    serverSha = data.sha256 ?? null;
    baseline = JSON.stringify([markdown, description, model, color, tools, argumentHint]);
    hydrated = true;
  });

  const isDeleted = $derived(!!query.data?.deleted_at);
  const canManage = $derived($authStore.can("content.manage"));
  const lockedReason = $derived(!canManage ? "Needs content.manage" : undefined);

  const hasModel = $derived(type !== "output-styles");
  const colorValue = $derived(color || "none");

  // Storing a deleted slug revives it, so Restore is a save; the toast says which.
  let wasDeleted = false;
  const save = createMutation(() => ({
    mutationFn: () => {
      submitted = draft;
      wasDeleted = isDeleted;
      const payload: ArtifactStorePayload = { slug, description };
      if (hasModel) payload.model = model === INHERIT_MODEL ? undefined : model;
      if (type === "subagents") {
        payload.color = color || undefined;
        payload.tools = tools;
      }
      if (type === "commands") {
        payload.argument_hint = argumentHint || undefined;
        payload.allowed_tools = tools;
      }
      payload.body = markdown;
      return cfg.api.store(payload);
    },
    onSuccess: (result) => {
      baseline = submitted;
      serverSha = result.sha256 ?? null;
      toast.success(
        wasDeleted ? `${singular[0]!.toUpperCase()}${singular.slice(1)} restored`
          : result.status === "unchanged" ? "No changes to save" : `${singular[0]!.toUpperCase()}${singular.slice(1)} ${result.status}`,
      );
      void qc.invalidateQueries({ queryKey: [...cfg.keys.all] });
      void qc.invalidateQueries({ queryKey: [...cfg.keys.detail(slug)] });
    },
    onError: (err: unknown) => toast.error(err instanceof ApiError ? err.message : "Failed to save"),
  }));

  let deleteOpen = $state(false);
  const remove = createMutation(() => ({
    mutationFn: () => cfg.api.delete(slug),
    onSuccess: () => {
      toast.success(`${singular[0]!.toUpperCase()}${singular.slice(1)} "${slug}" deleted`);
      void qc.invalidateQueries({ queryKey: [...cfg.keys.all] });
      baseline = draft;
      void goto(listHref);
    },
    onError: (err: unknown) => toast.error(err instanceof ApiError ? err.message : "Failed to delete"),
  }));

  const previewFrontmatter = $derived.by<Record<string, unknown>>(() => {
    const inherit = model === INHERIT_MODEL ? undefined : model;
    if (type === "subagents") return { name: slug, description, model: inherit, color: color || undefined, tools };
    if (type === "commands") return { description, "argument-hint": argumentHint || undefined, model: inherit, "allowed-tools": tools };
    return { name: slug, description };
  });
</script>

{#if query.isLoading}
  <PageShell title={slug} description={singular}><StateBlock state="loading" /></PageShell>
{:else if query.isError}
  <PageShell title={slug} description={singular}>
    <StateBlock state="error" cause={query.error} message={query.error instanceof Error ? query.error.message : `Failed to load ${singular}`} onRetry={() => void query.refetch()} />
  </PageShell>
{:else}
  <DocumentEditor {dirty} pending={save.isPending} error={save.error ?? remove.error} saved={save.isSuccess} title={query.data?.display_name || slug} description={`${singular} · ${slug}`}>
    {#snippet actions()}
      <Button variant="outline" href={listHref}><ArrowLeft class="h-4 w-4" />Back</Button>
      {#if isDeleted && canManage}
        <Button variant="outline" onclick={() => save.mutate()} disabled={save.isPending}>
          <RotateCcw class="h-4 w-4" />
          Restore {singular}
        </Button>
      {/if}
      <Button onclick={() => save.mutate()} disabled={save.isPending || !canManage} title={lockedReason}>
        <Save class="h-4 w-4" />
        {save.isPending ? "Saving…" : `Save ${singular}`}
      </Button>
    {/snippet}
    {#snippet body()}
      {#if !canManage}
        <p class="rounded-md border bg-muted/40 p-3 text-body-sm text-muted-foreground">Read-only: your role cannot change the Library.</p>
      {/if}
      {#if isDeleted}
        <p class="rounded-md border bg-muted/40 p-3 text-body-sm text-muted-foreground">This {singular} is deleted, so hosts no longer receive it.{canManage ? ` Restore it to serve it again.` : ""}</p>
      {/if}
        <FormField id="fm-description" label="Description" required={type !== "output-styles"}>
          <Textarea id="fm-description" rows={3} bind:value={description} readonly={!canManage} />
        </FormField>
      <div class="space-y-2">
        <label for="artifact-body" class="text-body font-medium">Body (Markdown)</label>
        <Textarea
          id="artifact-body" aria-label={`${singular[0]!.toUpperCase()}${singular.slice(1)} body`}
          class="min-h-[60vh] resize-y font-mono text-base leading-relaxed"
          spellcheck="false"
          autocomplete="off"
          bind:value={markdown}
          readonly={!canManage}
        />
      </div>
    {/snippet}
    {#snippet preview()}
      <div class="space-y-2">
        <span class="text-body font-medium">Generated .md preview</span>
        <MdPreview frontmatter={previewFrontmatter} body={markdown} />
      </div>
    {/snippet}
    {#snippet settings()}
      <div role="group" aria-label={`${singular[0]!.toUpperCase()}${singular.slice(1)} controls`} class="space-y-3">
        {#if isDeleted}<Badge variant="destructive">deleted</Badge>{/if}

        {#if type === "commands"}
          <FormField id="fm-argument-hint" label="Argument hint">
            <Input id="fm-argument-hint" bind:value={argumentHint} placeholder="e.g. [pr-number]" />
          </FormField>
        {/if}
        {#if hasModel}
          <FormField id="fm-model" label="Model">
            <ModelSelect bind:value={model} options={CLAUDE_MODELS} label="Model" placeholder="Inherit" fallback={INHERIT_MODEL} />
          </FormField>
        {/if}
        {#if type === "subagents"}
          <FormField id="fm-color" label="Color">
            <Select.Root type="single" value={colorValue} onValueChange={(v) => (color = !v || v === "none" ? "" : v)}>
              <Select.Trigger id="fm-color" class="w-full" aria-label="Color">
                <Select.Value placeholder="None">{color || "None"}</Select.Value>
              </Select.Trigger>
              <Select.Content>
                <Select.Item value="none" label="None">None</Select.Item>
                {#each SUBAGENT_COLORS as c (c)}<Select.Item value={c} label={c}>{c}</Select.Item>{/each}
              </Select.Content>
            </Select.Root>
          </FormField>
        {/if}
        {#if type === "subagents" || type === "commands"}
          <div class="space-y-1.5">
            <span id="artifact-tools-label" class="text-body-sm font-medium">{type === "commands" ? "Allowed tools" : "Tools"}</span>
            <RepeatableList bind:items={tools} label="Tool" labelledby="artifact-tools-label" placeholder="tool name" addLabel="Add tool" />
          </div>
        {/if}
        {#if serverSha}
          <details class="border-t pt-3 text-body-sm">
            <summary class="w-fit cursor-pointer text-muted-foreground">Details</summary>
            <p class="mt-2 break-all font-mono text-caption text-muted-foreground">sha256: {serverSha}</p>
          </details>
        {/if}
      </div>
    {/snippet}
    {#snippet danger()}
      {#if isDeleted}
        <p class="text-body-sm text-muted-foreground">Already deleted.{canManage ? ` Use Restore ${singular} above to serve it again.` : ""}</p>
      {:else}
        <p class="mb-2 text-body-sm text-muted-foreground">{deleteConsequence(singular)}</p>
        <Button variant="destructive" onclick={() => (deleteOpen = true)} disabled={remove.isPending || !canManage} title={lockedReason}>
          <Trash2 class="h-4 w-4" />
          Delete {singular}
        </Button>
      {/if}
    {/snippet}
  </DocumentEditor>
{/if}

<ConfirmDialog
  bind:open={deleteOpen}
  title={`Delete ${singular}`}
  description={`${slug}: ${deleteConsequence(singular)}`}
  confirmLabel={`Delete ${singular}`}
  destructive
  busy={remove.isPending}
  onConfirm={() => remove.mutate()}
/>
