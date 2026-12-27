<script lang="ts">
  /** A skill: its manifest, and beside it the name and purpose agents choose it by. Built-in and imported skills are only read here. */
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import RefreshCw from "@lucide/svelte/icons/refresh-cw";
  import Sparkles from "@lucide/svelte/icons/sparkles";
  import { skillsApi } from "#lib/api/skills.ts";
  import { MATTPOCOCK_REPOSITORY } from "#lib/api/skillSources.ts";
  import type { SkillDetail } from "#lib/api/types.ts";
  import { Fact, Facts, IconAction, PageShell, StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import AiAssistDialog from "./AiAssistDialog.svelte";
  import DocumentFrame from "./DocumentFrame.svelte";
  import SkillSourceSheet from "./SkillSourceSheet.svelte";
  import { headOf, startsOnItsOwn } from "./frontmatter";
  import { DOC_LISTS, skillSource } from "./library-types";

  let { slug }: { slug: string } = $props();

  const qc = useQueryClient();
  const refresh = () => void qc.invalidateQueries({ queryKey: ["skills"] });
  const query = createQuery<SkillDetail>(() => ({ queryKey: ["skills", slug] as readonly string[], queryFn: () => skillsApi.get(slug) }));

  type Draft = { manifest: string; displayName: string; description: string };
  let draft = $state<Draft>({ manifest: "", displayName: "", description: "" });
  let stored = $state<Draft | null>(null);
  const dirty = $derived(!!stored && JSON.stringify(draft) !== JSON.stringify(stored));

  // Once: a refresh behind the editor never replaces what is being written.
  $effect(() => {
    const data = query.data;
    if (!data || stored) return;
    draft = { manifest: data.manifest ?? "", displayName: data.display_name ?? "", description: data.description ?? "" };
    stored = $state.snapshot(draft);
  });

  const skill = $derived(query.data);
  const source = $derived(skill ? skillSource(skill) : null);
  const isMattPocock = $derived(source === "Matt Pocock");

  const save = createMutation(() => ({
    mutationFn: async () => {
      const sent = $state.snapshot(draft);
      await skillsApi.store({ slug, manifest: sent.manifest, display_name: sent.displayName, description: sent.description });
      return sent;
    },
    onSuccess: (sent) => { stored = sent; refresh(); },
  }));
  const restore = createMutation(() => ({ mutationFn: () => DOC_LISTS.skills.restore(slug), onSuccess: refresh }));
  const remove = createMutation(() => ({
    mutationFn: () => skillsApi.delete(slug),
    onSuccess: () => {
      toast.success(`Skill "${slug}" deleted`);
      stored = $state.snapshot(draft);
      refresh();
      void goto(resolve("library"));
    },
  }));

  let assistOpen = $state(false);
  let sourceOpen = $state(false);
  function applyDraft(result: { manifest?: string; display_name?: string; description?: string }) {
    draft = { manifest: result.manifest ?? draft.manifest, displayName: draft.displayName || result.display_name || "", description: draft.description || result.description || "" };
  }
</script>

{#snippet from()}{source === "Built in" ? source : `From ${source}`}{/snippet}
{#snippet sourceMenu()}<DropdownMenu.Item onclick={() => (sourceOpen = true)}><RefreshCw /> Source settings…</DropdownMenu.Item>{/snippet}

{#if query.isLoading || (skill && !stored)}
  <PageShell title={slug}><StateBlock state="loading" message="Loading the skill" rows={8} /></PageShell>
{:else if query.isError}
  <PageShell title={slug}><StateBlock state="error" cause={query.error} message={`Could not load this skill: ${query.error.message}`} onRetry={() => void query.refetch()} /></PageShell>
{:else}
  <DocumentFrame
    singular="skill"
    title={draft.displayName || slug}
    bind:text={draft.manifest}
    textId="skill-manifest"
    textLabel="Skill manifest"
    head={headOf(draft.manifest)}
    deletedAt={skill?.deleted_at}
    origin={source ? from : undefined}
    menu={isMattPocock ? sourceMenu : undefined}
    {dirty} pending={save.isPending} saved={save.isSuccess} error={save.error}
    onSave={() => save.mutate()}
    onUndo={() => { if (stored) draft = $state.snapshot(stored); }}
    onRestore={() => restore.mutate()} restoring={restore.isPending}
    onDelete={() => remove.mutate()} deleting={remove.isPending}
  >
    {#snippet tools()}<IconAction label="AI assist" onclick={() => (assistOpen = true)}><Sparkles /></IconAction>{/snippet}
    {#snippet details({ editable })}
      <div role="group" aria-label="Skill controls" class="space-y-6">
        {#if editable}
          <div class="space-y-4">
            <FormField id="meta-display-name" label="Name"><Input id="meta-display-name" bind:value={draft.displayName} placeholder={slug} /></FormField>
            <FormField id="meta-description" label="Purpose" hint="Agents choose a skill by this.">
              {#snippet children({ describedBy })}<Textarea id="meta-description" aria-describedby={describedBy} class="field-sizing-content max-h-60 min-h-20 resize-none text-body" bind:value={draft.description} />{/snippet}
            </FormField>
          </div>
        {/if}
        <Facts label="About this skill" class="[&>div]:grid-cols-[6.5rem_minmax(0,1fr)]">
          {#if !editable && draft.description}<Fact label="Purpose" value={draft.description} />{/if}
          <Fact label="Agents use it" value={startsOnItsOwn(draft.manifest) ? "on their own" : "only when asked to"} />
          <Fact label="Address"><span class="flex items-start gap-1"><span class="min-w-0 font-mono text-body-sm [overflow-wrap:anywhere]">{skill?.uri ?? `skill://${slug}`}</span><CopyButton value={skill?.uri ?? `skill://${slug}`} aria-label="Copy address" variant="ghost" size="icon" class="-my-1.5 h-7 w-7 shrink-0" /></span></Fact>
          {#if source}<Fact label="Source">{#if isMattPocock}<a class="link" href={MATTPOCOCK_REPOSITORY} target="_blank" rel="noreferrer">mattpocock/skills</a>{:else}{source}{/if}</Fact>{/if}
          {#if skill?.source_path}<Fact label="File" value={skill.source_path} mono class="[overflow-wrap:anywhere]" />{/if}
          {#if skill?.source_revision}<Fact label="Revision"><span class="font-mono text-body-sm" title={skill.source_revision}>{skill.source_revision.slice(0, 12)}</span></Fact>{/if}
          {#if skill?.source_license}<Fact label="License" value={skill.source_license} />{/if}
          <Fact label="Changed"><Timestamp value={skill?.updated_at} /></Fact>
          {#if skill?.sha256}<Fact label="Checksum"><span class="font-mono text-body-sm" title={skill.sha256}>{skill.sha256.slice(0, 12)}…</span></Fact>{/if}
        </Facts>
      </div>
    {/snippet}
  </DocumentFrame>
{/if}

{#if isMattPocock}<SkillSourceSheet bind:open={sourceOpen} />{/if}
<AiAssistDialog bind:open={assistOpen} skill={{ slug, ...draft }} onDraft={applyDraft} onApplyManifest={(next) => (draft.manifest = next)} />
