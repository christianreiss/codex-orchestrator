<script lang="ts">
  /** Creates a project: what it is called, the slug agents use for it (from the title until somebody types one) and one line about it. */
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import { DraftGuard, MoreOptions } from "#lib/components/page/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import FormField from "#lib/components/ui/form-field/FormField.svelte";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Label } from "#lib/components/ui/label/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { createProject, projectKeys } from "#lib/api/projects.ts";
  import { askDiscard } from "#lib/utils/discard.svelte.ts";

  type Props = { open: boolean; onOpenChange?: (open: boolean) => void };
  let { open = $bindable(), onOpenChange }: Props = $props();
  const qc = useQueryClient();

  const EMPTY = { title: "", slug: "", description: "", name: "", roster: "" };
  let draft = $state({ ...EMPTY });
  let ownSlug = $state(false);
  let checked = $state(false);
  const dirty = $derived(Object.values(draft).some(Boolean));

  const slugify = (text: string) => text.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
  const slugError = $derived(!checked ? null : !draft.slug ? "Give the project a slug." : /^[a-z0-9][a-z0-9-]*$/.test(draft.slug) ? null : "Use kebab-case: lowercase letters, digits and hyphens.");

  function reset(): void { draft = { ...EMPTY }; ownSlug = false; checked = false; create.reset(); }
  async function setOpen(next: boolean): Promise<void> {
    if (!next && (create.isPending || (dirty && !(await askDiscard("Discard the new project?"))))) return;
    open = next;
    if (!next) reset();
    onOpenChange?.(next);
  }

  const create = createMutation(() => ({
    mutationFn: () => {
      const about = Object.fromEntries((["title", "name", "description"] as const).map((key) => [key, draft[key].trim()]).filter(([, value]) => value));
      return createProject({ slug: draft.slug, about: Object.keys(about).length ? about : null, roster_markdown: draft.roster.trim() ? draft.roster : undefined });
    },
    onSuccess: (data) => {
      const slug = data.project?.slug ?? draft.slug;
      toast.success(`Project ${slug} created`);
      void qc.invalidateQueries({ queryKey: projectKeys.list });
      reset();
      open = false;
      onOpenChange?.(false);
      void goto(resolve(`projects/${encodeURIComponent(slug)}`));
    },
  }));

  function submit(event: SubmitEvent): void {
    event.preventDefault();
    checked = true;
    if (!slugError && !create.isPending) create.mutate();
  }
</script>

<DraftGuard dirty={open && dirty} />
<Sheet.Root bind:open={() => open, setOpen}>
  <Sheet.Content side="right" class="flex w-full flex-col sm:max-w-md">
    <Sheet.Header><Sheet.Title>New project</Sheet.Title></Sheet.Header>
    <form class="flex min-h-0 flex-1 flex-col gap-4" onsubmit={submit} novalidate>
      <FormField id="new-project-title" label="Title">
        {#snippet children()}<Input id="new-project-title" bind:value={draft.title} placeholder="Checkout v2" autocomplete="off" oninput={() => { if (!ownSlug) draft.slug = slugify(draft.title); }} />{/snippet}
      </FormField>
      <div class="space-y-1.5">
        <Label for="new-project-slug">Slug <span class="ml-0.5 text-destructive" aria-hidden="true">*</span></Label>
        <Input id="new-project-slug" bind:value={draft.slug} class="font-mono text-body-sm" placeholder="checkout-v2" autocomplete="off" spellcheck={false} required aria-invalid={slugError ? true : undefined} aria-describedby="new-project-slug-note" oninput={() => { ownSlug = draft.slug !== ""; }} onblur={() => { if (draft.slug) checked = true; }} />
        {#if slugError}<p id="new-project-slug-note" role="alert" class="text-body-sm text-destructive">{slugError}</p>
        {:else}<p id="new-project-slug-note" class="text-body-sm text-muted-foreground">Agents and links use it. It cannot be changed later.</p>{/if}
      </div>
      <FormField id="new-project-description" label="Description">
        {#snippet children()}<Textarea id="new-project-description" bind:value={draft.description} rows={2} placeholder="What this project is for, in one line" />{/snippet}
      </FormField>
      <MoreOptions summary={[draft.name && "short name", draft.roster && "roster"].filter(Boolean).join(", ") || undefined}>
        <FormField id="new-project-name" label="Short name">
          {#snippet children()}<Input id="new-project-name" bind:value={draft.name} autocomplete="off" />{/snippet}
        </FormField>
        <FormField id="new-project-roster" label="Roster" hint="Who is on this project, in Markdown.">
          {#snippet children(control)}<Textarea id="new-project-roster" bind:value={draft.roster} rows={5} class="font-mono text-body-sm" aria-describedby={control.describedBy} placeholder={"- @alice: owner\n- @bob: reviewer"} />{/snippet}
        </FormField>
      </MoreOptions>
      {#if create.error}<p role="alert" class="text-body-sm text-destructive">{create.error.message}</p>{/if}
      <Sheet.Footer><Button variant="outline" type="button" onclick={() => void setOpen(false)}>Cancel</Button><Button type="submit" disabled={create.isPending}>{create.isPending ? "Creating…" : "Create project"}</Button></Sheet.Footer>
    </form>
  </Sheet.Content>
</Sheet.Root>
