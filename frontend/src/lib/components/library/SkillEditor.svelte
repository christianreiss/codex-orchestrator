<script lang="ts">
  /**
   * The skill editor: manifest first with a live preview beside it, metadata
   * and "skill controls" in the collapsed Settings, delete last. Skills that
   * are managed or synchronized from an upstream source are read-only.
   */
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { toast } from "svelte-sonner";
  import ArrowLeft from "@lucide/svelte/icons/arrow-left";
  import ExternalLink from "@lucide/svelte/icons/external-link";
  import RotateCcw from "@lucide/svelte/icons/rotate-ccw";
  import Save from "@lucide/svelte/icons/save";
  import Sparkles from "@lucide/svelte/icons/sparkles";
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import { authStore } from "#lib/stores/auth.ts";
  import { skillsApi } from "#lib/api/skills.ts";
  import { MATTPOCOCK_REPOSITORY } from "#lib/api/skillSources.ts";
  import { ApiError } from "#lib/api/client.ts";
  import type { SkillDetail } from "#lib/api/types.ts";
  import { DocumentEditor, PageShell, StateBlock } from "#lib/components/page/index.ts";
  import { Badge } from "#lib/components/ui/badge/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import RenderedMarkdown from "#lib/components/authoring/RenderedMarkdown.svelte";
  import AiAssistDialog from "./AiAssistDialog.svelte";
  import SkillSourceSheet from "./SkillSourceSheet.svelte";
  import { deleteConsequence } from "./library-types";

  let { slug }: { slug: string } = $props();

  const qc = useQueryClient();
  const listHref = resolve("library");

  const query = createQuery<SkillDetail>(
    () => ({ queryKey: ["skills", slug] as readonly string[], queryFn: () => skillsApi.get(slug) }),
  );

  let manifest = $state("");
  let displayName = $state("");
  let description = $state("");
  let serverSha = $state<string | null>(null);
  let hydrated = $state(false);
  let baseline = $state("");
  let submitted = "";
  const draft = $derived(JSON.stringify([manifest, displayName, description]));
  const dirty = $derived(hydrated && draft !== baseline);

  $effect(() => {
    const data = query.data;
    if (!data || hydrated) return;
    manifest = data.manifest ?? "";
    displayName = data.display_name ?? "";
    description = data.description ?? "";
    serverSha = data.sha256 ?? null;
    baseline = JSON.stringify([manifest, displayName, description]);
    hydrated = true;
  });

  const sourceType = $derived(query.data?.source_type?.trim() || null);
  const isMattPocock = $derived(sourceType?.toLowerCase().includes("mattpocock") ?? false);
  const sourceLabel = $derived(isMattPocock ? "Matt Pocock" : sourceType);
  const isManaged = $derived(query.data?.managed === true || sourceType !== null);
  const isDeleted = $derived(!!query.data?.deleted_at);
  const canManage = $derived($authStore.can("content.manage"));
  /** Nothing can be changed here: the skill is synchronized, or the role cannot write. */
  const locked = $derived(isManaged || !canManage);
  const lockedReason = $derived(isManaged ? "Synchronized skills are read-only" : !canManage ? "Needs content.manage" : undefined);
  let sourceOpen = $state(false);

  const save = createMutation(() => ({
    mutationFn: () => { submitted = draft; return skillsApi.store({ slug, manifest, display_name: displayName, description }); },
    onSuccess: (result) => {
      baseline = submitted;
      serverSha = result.sha256 ?? null;
      toast.success(result.status === "unchanged" ? "No changes to save" : `Skill ${result.status}`);
      void qc.invalidateQueries({ queryKey: ["skills"] });
      void qc.invalidateQueries({ queryKey: ["skills", slug] });
    },
    onError: (err: unknown) => toast.error(err instanceof ApiError ? err.message : "Failed to save"),
  }));

  // Storing a deleted slug revives it, so Restore is a store of the content as saved.
  const restore = createMutation(() => ({
    mutationFn: () => {
      const data = query.data;
      if (!data) throw new Error("Skill not loaded");
      return skillsApi.store({ slug, manifest: data.manifest ?? "", display_name: data.display_name ?? undefined, description: data.description ?? undefined });
    },
    onSuccess: () => {
      toast.success(`Skill "${slug}" restored`);
      void qc.invalidateQueries({ queryKey: ["skills"] });
      void qc.invalidateQueries({ queryKey: ["skills", slug] });
    },
    onError: (err: unknown) => toast.error(err instanceof ApiError ? err.message : "Failed to restore"),
  }));

  let deleteOpen = $state(false);
  const remove = createMutation(() => ({
    mutationFn: () => skillsApi.delete(slug),
    onSuccess: () => {
      toast.success(`Skill "${slug}" deleted`);
      void qc.invalidateQueries({ queryKey: ["skills"] });
      baseline = draft;
      void goto(listHref);
    },
    onError: (err: unknown) => toast.error(err instanceof ApiError ? err.message : "Failed to delete"),
  }));

  let assistOpen = $state(false);
  function applyDraft(result: { manifest?: string; display_name?: string; description?: string }) {
    manifest = result.manifest ?? manifest;
    if (result.display_name && !displayName) displayName = result.display_name;
    if (result.description && !description) description = result.description;
  }

  const metadata = $derived(
    [
      { label: "sha256", value: serverSha ? `${serverSha.slice(0, 12)}…` : null, title: serverSha ?? undefined, mono: true },
      { label: "URI", value: query.data?.uri ?? null, mono: true },
      { label: "Upstream revision", value: query.data?.source_revision ? `${query.data.source_revision.slice(0, 12)}…` : null, title: query.data?.source_revision ?? undefined, mono: true },
      { label: "Source path", value: query.data?.source_path ?? null, mono: true },
      { label: "License", value: query.data?.source_license ?? null, mono: false },
    ].filter((item) => item.value),
  );
</script>

{#if query.isLoading}
  <PageShell title={slug} description="skill"><StateBlock state="loading" /></PageShell>
{:else if query.isError}
  <PageShell title={slug} description="skill">
    <StateBlock state="error" cause={query.error} message={query.error instanceof Error ? query.error.message : "Failed to load skill"} onRetry={() => void query.refetch()} />
  </PageShell>
{:else}
  <DocumentEditor {dirty} pending={save.isPending} error={save.error ?? remove.error} saved={save.isSuccess} title={displayName || slug} description={`skill · ${slug}`}>
    {#snippet actions()}
      <Button variant="outline" href={listHref}><ArrowLeft class="h-4 w-4" />Back</Button>
      {#if isDeleted && canManage && !isManaged}
        <Button variant="outline" onclick={() => restore.mutate()} disabled={restore.isPending}>
          <RotateCcw class="h-4 w-4" />
          {restore.isPending ? "Restoring…" : "Restore skill"}
        </Button>
      {/if}
      <Button variant="outline" onclick={() => (assistOpen = true)} disabled={locked} title={lockedReason}>
        <Sparkles class="h-4 w-4" />
        AI assist
      </Button>
      <Button onclick={() => save.mutate()} disabled={save.isPending || locked} title={lockedReason}>
        <Save class="h-4 w-4" />
        {save.isPending ? "Saving…" : "Save skill"}
      </Button>
    {/snippet}
    {#snippet body()}
      <div class="space-y-2">
        {#if isManaged}
          <p class="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md border bg-muted/40 p-3 text-body-sm text-muted-foreground">
            <span>
              {#if sourceType}
                This skill is synchronized from
                {#if isMattPocock}
                  <a href={MATTPOCOCK_REPOSITORY} target="_blank" rel="noreferrer" class="inline-flex items-center gap-1 font-medium text-foreground underline underline-offset-2">
                    mattpocock/skills
                    <ExternalLink class="h-3 w-3" />
                  </a>
                {:else}
                  <span class="font-medium text-foreground">{sourceType}</span>
                {/if}
                and is read-only here.
              {:else}
                This skill is managed by the system and cannot be edited or deleted.
              {/if}
            </span>
            {#if isMattPocock}
              <Button variant="outline" size="sm" onclick={() => (sourceOpen = true)}>Source settings</Button>
            {/if}
          </p>
        {:else if !canManage}
          <p class="rounded-md border bg-muted/40 p-3 text-body-sm text-muted-foreground">Read-only: your role cannot change the Library.</p>
        {/if}
        {#if isDeleted}
          <p class="rounded-md border bg-muted/40 p-3 text-body-sm text-muted-foreground">This skill is deleted, so hosts no longer receive it.{canManage && !isManaged ? " Restore it to serve it again." : ""}</p>
        {/if}
        <label for="skill-manifest" class="text-body font-medium">Manifest (Markdown)</label>
        <Textarea
          id="skill-manifest" aria-label="Skill manifest"
          class="min-h-[60vh] resize-y font-mono text-base leading-relaxed"
          spellcheck="false"
          autocomplete="off"
          bind:value={manifest}
          readonly={locked}
        />
        <p class="text-body-sm text-muted-foreground">The manifest is the source of truth. Saving updates the sha256.</p>
      </div>
    {/snippet}
    {#snippet preview()}
      <div class="space-y-2">
        <span class="text-body font-medium">Rendered preview</span>
        <RenderedMarkdown source={manifest} />
      </div>
    {/snippet}
    {#snippet settings()}
      <div role="group" aria-label="Skill controls" class="space-y-3">
        {#if isDeleted}
          <Badge variant="destructive">deleted</Badge>
        {:else if isManaged}
          <Badge variant="secondary">{sourceLabel ?? "managed"}</Badge>
        {/if}
        <FormField id="meta-display-name" label="Display name">
          <Input id="meta-display-name" bind:value={displayName} disabled={locked} />
        </FormField>
        <FormField id="meta-description" label="Description">
          <Textarea id="meta-description" rows={3} bind:value={description} disabled={locked} />
        </FormField>
        {#if metadata.length}
          <details class="border-t pt-3 text-body-sm">
            <summary class="w-fit cursor-pointer text-muted-foreground">Details</summary>
            <dl class="mt-2 grid gap-x-4 gap-y-2 sm:grid-cols-2">
              {#each metadata as item (item.label)}
                <div class="min-w-0">
                  <dt class="text-muted-foreground">{item.label}</dt>
                  <dd class={item.mono ? "break-all font-mono" : undefined} title={item.title}>{item.value}</dd>
                </div>
              {/each}
            </dl>
          </details>
        {/if}
      </div>
    {/snippet}
    {#snippet danger()}
      {#if isDeleted}
        <p class="text-body-sm text-muted-foreground">Already deleted. {canManage && !isManaged ? "Use Restore skill above to serve it again." : ""}</p>
      {:else}
        <p class="mb-2 text-body-sm text-muted-foreground">{deleteConsequence("skill")}</p>
        <Button variant="destructive" onclick={() => (deleteOpen = true)} disabled={remove.isPending || locked} title={lockedReason}>
          <Trash2 class="h-4 w-4" />
          Delete skill
        </Button>
      {/if}
    {/snippet}
  </DocumentEditor>
{/if}

{#if isMattPocock}<SkillSourceSheet bind:open={sourceOpen} />{/if}

<AiAssistDialog
  bind:open={assistOpen}
  skill={{ slug, manifest, displayName, description }}
  onDraft={applyDraft}
  onApplyManifest={(next) => (manifest = next)}
/>

<ConfirmDialog
  bind:open={deleteOpen}
  title="Delete skill"
  description={`${slug}: ${deleteConsequence("skill")}`}
  confirmLabel="Delete skill"
  destructive
  busy={remove.isPending}
  onConfirm={() => remove.mutate()}
/>
