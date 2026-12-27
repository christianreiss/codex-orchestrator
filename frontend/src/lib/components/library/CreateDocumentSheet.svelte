<script lang="ts">
  /** The "New …" form of any named Library document. Opens the editor once the document exists. */
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { toast } from "svelte-sonner";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { capitalized, libraryDocHref, slugOf, type CreateInput, type DocListConfig } from "./library-types";

  let { open = $bindable(), config }: { open: boolean; config: DocListConfig } = $props();

  const qc = useQueryClient();
  let name = $state("");
  /** Follows the name until somebody writes a slug of their own. */
  let ownSlug = $state<string | null>(null);
  let description = $state("");
  let slugError = $state<string | undefined>();
  const slug = $derived(ownSlug ?? (config.hasDisplayName ? slugOf(name) : ""));
  const slugLabel = $derived(config.hasDisplayName ? "Slug" : "Name");

  const create = createMutation(() => ({
    mutationFn: (input: CreateInput) => config.create(input),
    onSuccess: (data, input) => {
      toast.success(`${capitalized(config.singular)} "${input.slug}" created`);
      void qc.invalidateQueries({ queryKey: [...config.invalidateKey] });
      open = false;
      name = description = "";
      ownSlug = null;
      void goto(resolve(libraryDocHref(config.id, data.slug ?? input.slug).slice(1)));
    },
  }));

  function submit(event: SubmitEvent) {
    event.preventDefault();
    const value = slug.trim();
    slugError = !value ? `Give it a ${slugLabel.toLowerCase()}.` : /^[a-z0-9][a-z0-9._-]*$/i.test(value) ? undefined : "Use letters, numbers, hyphens, periods or underscores.";
    if (slugError) return void document.getElementById("new-doc-slug")?.focus();
    create.mutate({ slug: value, name: name.trim() || value, description: description.trim() });
  }
</script>

<Sheet.Root bind:open>
  <Sheet.Content side="right" class="flex w-full flex-col sm:max-w-md">
    <Sheet.Header><Sheet.Title>New {config.singular}</Sheet.Title></Sheet.Header>
    <form class="flex flex-1 flex-col" onsubmit={submit} novalidate>
      <div class="space-y-5">
        {#if config.hasDisplayName}
          <FormField id="new-doc-name" label="Name">
            <Input id="new-doc-name" bind:value={name} autocomplete="off" placeholder="Project coordination" />
          </FormField>
        {/if}
        <FormField id="new-doc-slug" label={slugLabel} hint={config.hasDisplayName ? "How agents call it. It cannot be changed later." : "It cannot be changed later."} error={slugError}>
          {#snippet children(field)}
            <Input id="new-doc-slug" class="font-mono" placeholder={config.slugPlaceholder} value={slug} oninput={(event) => { ownSlug = event.currentTarget.value; slugError = undefined; }} autocomplete="off" autocapitalize="off" spellcheck={false} aria-describedby={field.describedBy} aria-invalid={field.invalid} />
          {/snippet}
        </FormField>
        <FormField id="new-doc-description" label="Purpose" hint={config.id === "output-styles" || config.id === "commands" ? undefined : "Agents decide by this line whether to use it."}>
          {#snippet children(field)}
            <Textarea id="new-doc-description" class="text-body" rows={3} placeholder={config.descriptionPlaceholder} bind:value={description} aria-describedby={field.describedBy} />
          {/snippet}
        </FormField>
      </div>
      <Sheet.Footer>
        <Button type="button" variant="outline" onclick={() => (open = false)}>Cancel</Button>
        <Button type="submit" disabled={create.isPending}>{create.isPending ? "Creating…" : `Create ${config.singular}`}</Button>
      </Sheet.Footer>
    </form>
  </Sheet.Content>
</Sheet.Root>
