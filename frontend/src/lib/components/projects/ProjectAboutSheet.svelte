<script lang="ts">
  /**
   * What a project is for and who is on it, edited in a side sheet. The two parts save on their own;
   * "AI assist" drafts either from the project's content and never replaces text typed meanwhile.
   * The full project is fetched only while the sheet is open.
   */
  import { untrack } from "svelte";
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import Pencil from "@lucide/svelte/icons/pencil";
  import Sparkles from "@lucide/svelte/icons/sparkles";
  import RenderedMarkdown from "#lib/components/authoring/RenderedMarkdown.svelte";
  import { DraftGuard, EditorForm, Fact, Facts, IconAction, ReadOnly, Section, StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import FormField from "#lib/components/ui/form-field/FormField.svelte";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { assistProject, fetchProject, projectKeys, updateAbout, updateRoster } from "#lib/api/projects.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { askDiscard } from "#lib/utils/discard.svelte.ts";

  type Props = { slug: string; open: boolean };
  let { slug, open = $bindable() }: Props = $props();
  const qc = useQueryClient();
  const canManage = $derived($authStore.can("projects.manage"));
  const detail = createQuery(() => ({ queryKey: projectKeys.detail(slug), queryFn: () => fetchProject(slug), enabled: open && slug.length > 0 }));

  type About = { title: string; name: string; description: string };
  const FIELDS = ["title", "name", "description"] as const;
  let stored = $state<About>({ title: "", name: "", description: "" });
  let about = $state<About>({ title: "", name: "", description: "" });
  let storedRoster = $state("");
  let roster = $state("");
  let editingRoster = $state(false);
  const changedIn = (draft: About) => FIELDS.filter((key) => draft[key].trim() !== stored[key].trim());
  const aboutChanged = $derived(changedIn(about).length > 0);
  const rosterChanged = $derived(roster !== storedRoster);
  /** Read under the heading "Roster", so the text's own first heading of that name is not said again. */
  const rosterText = $derived(roster.replace(/^\s*#{1,6}[ \t]*roster[ \t]*(?:\r?\n|$)/i, ""));

  const words = (source: unknown): About => {
    const from = (source ?? {}) as Record<string, unknown>;
    return Object.fromEntries(FIELDS.map((key) => [key, typeof from[key] === "string" ? from[key] : ""])) as About;
  };
  const resetAbout = () => { about = { ...stored }; };
  const resetRoster = () => { roster = storedRoster; editingRoster = false; };

  // A refetch (another admin, an agent) refreshes what is stored but never overwrites unsaved edits; a field nobody touched here follows.
  $effect(() => {
    const project = detail.data?.project;
    if (!project) return;
    untrack(() => {
      const edited = Object.fromEntries(changedIn(about).map((key) => [key, about[key]]));
      const keepRoster = rosterChanged;
      stored = words(project.about);
      about = { ...stored, ...edited };
      storedRoster = project.roster_markdown ?? "";
      if (!keepRoster) roster = storedRoster;
    });
  });

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: projectKeys.detail(slug) });
    void qc.invalidateQueries({ queryKey: projectKeys.list });
  };
  const saveAbout = createMutation(() => ({
    // Only what changed here: agents keep more in this block than these three fields.
    mutationFn: async (draft: About) => {
      await updateAbout(slug, Object.fromEntries(changedIn(draft).map((key) => [key, draft[key].trim() || null])));
      return draft;
    },
    onSuccess: (draft) => { stored = draft; refresh(); },
  }));
  const saveRoster = createMutation(() => ({
    mutationFn: async (draft: string) => { await updateRoster(slug, draft); return draft; },
    onSuccess: (draft) => { storedRoster = draft; if (roster === draft) editingRoster = false; refresh(); },
  }));

  let assistNote = $state<{ text: string; failed: boolean } | null>(null);
  let generation = 0;
  const assist = createMutation(() => ({
    mutationFn: async (part: "about" | "roster") => {
      assistNote = null;
      const before = { generation, slug, draft: JSON.stringify(part === "about" ? about : roster) };
      return { data: await assistProject(slug), part, before };
    },
    onSuccess: ({ data, part, before }) => {
      if (!open || slug !== before.slug || before.generation !== generation) return;
      if (JSON.stringify(part === "about" ? about : roster) !== before.draft) {
        assistNote = { text: "Your draft changed while generating. It has been kept; generate again from the current draft.", failed: true };
        return;
      }
      if (part === "roster") {
        if (typeof data.roster_markdown === "string") { roster = data.roster_markdown; editingRoster = true; }
      } else {
        about = { ...about, ...Object.fromEntries(Object.entries(words(data.about)).filter(([, value]) => value)) };
      }
      assistNote = { text: data.assistant_message || "Draft ready. Read it, then save.", failed: false };
    },
    onError: (error) => { assistNote = { text: error.message, failed: true }; },
    meta: { inlineError: true },
  }));

  async function setOpen(next: boolean): Promise<void> {
    if (!next && (saveAbout.isPending || saveRoster.isPending || ((aboutChanged || rosterChanged) && !(await askDiscard("Discard the changes to the project details?"))))) return;
    if (!next) { resetAbout(); resetRoster(); assistNote = null; generation++; saveAbout.reset(); saveRoster.reset(); }
    open = next;
  }
</script>

{#snippet assistButton(part: "about" | "roster", label: string)}
  <Button type="button" variant="ghost" size="sm" disabled={assist.isPending} onclick={() => assist.mutate(part)}><Sparkles class="h-4 w-4" aria-hidden="true" />{assist.isPending && assist.variables === part ? "Drafting…" : label}</Button>
{/snippet}

<DraftGuard dirty={aboutChanged || rosterChanged} preserveOnSamePath />
<Sheet.Root bind:open={() => open, setOpen}>
  <Sheet.Content side="right" class="flex w-full flex-col gap-5 sm:max-w-xl">
    <Sheet.Header><Sheet.Title>Project details</Sheet.Title></Sheet.Header>
    {#if assistNote}<p role={assistNote.failed ? "alert" : "status"} class="text-body-sm {assistNote.failed ? 'text-destructive' : 'text-muted-foreground'}">{assistNote.text}</p>{/if}
    {#if detail.data}
      {#if detail.isError}<StateBlock state="stale" cause={detail.error} message="Could not refresh the project details" onRetry={() => void detail.refetch()} />{/if}
      {#if !canManage}<ReadOnly needs="projects.manage" />{/if}
      <Section title="About">
        <EditorForm label="About" onSave={() => saveAbout.mutate({ ...about })} onReset={resetAbout} dirty={aboutChanged} disabled={!canManage} pending={saveAbout.isPending} saved={saveAbout.isSuccess} error={saveAbout.error} saveLabel="Save project details">
          <FormField id="about-title" label="Title">
            {#snippet children()}<Input id="about-title" disabled={!canManage || saveAbout.isPending} bind:value={about.title} placeholder={slug} />{/snippet}
          </FormField>
          <FormField id="about-desc" label="Description">
            {#snippet children()}<Textarea id="about-desc" disabled={!canManage || saveAbout.isPending} bind:value={about.description} rows={2} placeholder="What this project is for, in one line" />{/snippet}
          </FormField>
          <FormField id="about-name" label="Short name">
            {#snippet children()}<Input id="about-name" class="max-w-56" disabled={!canManage || saveAbout.isPending} bind:value={about.name} />{/snippet}
          </FormField>
          {#snippet more()}{#if canManage}{@render assistButton("about", "AI assist")}{/if}{/snippet}
        </EditorForm>
      </Section>
      <Section title="Roster">
        {#snippet actions()}{#if canManage && roster && !editingRoster}<IconAction label="Edit roster" size="sm" side="left" onclick={() => (editingRoster = true)}><Pencil aria-hidden="true" /></IconAction>{/if}{/snippet}
        {#if roster && !editingRoster && !rosterChanged}
          <RenderedMarkdown source={rosterText} ariaLabel="Roster" />
        {:else if !canManage}
          <p class="text-body-sm text-muted-foreground">Nobody is listed.</p>
        {:else}
          <EditorForm label="Roster" onSave={() => saveRoster.mutate(roster)} onReset={resetRoster} dirty={rosterChanged} pending={saveRoster.isPending} saved={saveRoster.isSuccess} error={saveRoster.error} saveLabel="Save roster">
            <Textarea disabled={saveRoster.isPending} bind:value={roster} rows={8} class="font-mono text-body-sm" aria-label="Roster" placeholder={"- @alice: owner\n- @bob: reviewer"} />
            {#snippet more()}{@render assistButton("roster", "Draft roster")}{/snippet}
          </EditorForm>
        {/if}
      </Section>
      <Facts label="Project facts" class="border-t pt-2">
        <Fact label="Slug"><span class="flex items-center gap-1"><code class="min-w-0 break-all font-mono text-body-sm">{slug}</code><CopyButton value={slug} variant="ghost" size="icon-sm" class="-my-2" aria-label="Copy slug" toastMessage="Slug copied" /></span></Fact>
        <Fact label="Created"><Timestamp value={detail.data.project.created_at} absolute fallback="—" /></Fact>
      </Facts>
    {:else if detail.isError}
      <StateBlock state="error" cause={detail.error} message="Could not load the project details" onRetry={() => void detail.refetch()} />
    {:else}
      <StateBlock state="loading" message="Loading project details" rows={5} />
    {/if}
  </Sheet.Content>
</Sheet.Root>
