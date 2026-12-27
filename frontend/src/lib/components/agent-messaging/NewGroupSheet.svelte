<script lang="ts">
  /** A new group in a side sheet. Creating it makes nobody follow it. */
  import { toast } from "svelte-sonner";
  import { agentGroupCreateMutation } from "#lib/api/agentGroups.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { focusInvalid } from "#lib/utils/first-focus.ts";
  import { slugOf, validSlug } from "./messaging-words";

  let { open, enabled, onClose, onCreated }: { open: boolean; enabled: boolean; onClose: () => void; onCreated: (slug: string) => void } = $props();
  const uid = $props.id();
  // Kept while the sheet is closed, so a stray Escape costs nothing.
  let title = $state("");
  let typedSlug = $state<string | null>(null);
  let description = $state("");
  const slug = $derived((typedSlug ?? slugOf(title)).trim());
  /** Sent with something missing. */
  let asked = $state(false);
  const titleError = $derived(asked && !title.trim() ? "Give the group a name." : undefined);
  const slugError = $derived(slug !== "" && !validSlug(slug) ? "Lowercase letters, digits, dot, underscore or dash" : asked && !slug && title.trim() ? "Agents need a short name to follow it by." : undefined);
  const create = agentGroupCreateMutation();

  function save(event: SubmitEvent) {
    event.preventDefault();
    if (!enabled || create.isPending) return;
    if (!title.trim() || !validSlug(slug)) { asked = true; void focusInvalid(event.currentTarget as HTMLFormElement); return; }
    create.mutate({ slug, title: title.trim(), ...(description.trim() ? { description: description.trim() } : {}) }, {
      onSuccess: (result) => {
        toast.success(result.created ? "Group created; agents can follow it now" : "This group already exists");
        asked = false;
        title = "";
        typedSlug = null;
        description = "";
        onCreated(result.group.slug);
      },
    });
  }
</script>

<Sheet.Root {open} onOpenChange={(next) => { if (!next) onClose(); }}>
  <Sheet.Content side="right" class="flex w-full flex-col gap-5 sm:max-w-md">
    <Sheet.Header>
      <Sheet.Title>New group</Sheet.Title>
      <Sheet.Description>Agents choose themselves whether they follow it.</Sheet.Description>
    </Sheet.Header>
    <form id="{uid}-form" class="space-y-4" novalidate onsubmit={save}>
      <FormField id="{uid}-title" label="Name" error={titleError}>{#snippet children({ describedBy, invalid })}<Input id="{uid}-title" bind:value={title} maxlength={120} placeholder="Release review" aria-describedby={describedBy} aria-invalid={invalid} />{/snippet}</FormField>
      <FormField id="{uid}-slug" label="Short name" hint={`Agents follow group:${slug || "release-review"}`} error={slugError}>
        {#snippet children({ describedBy, invalid })}<Input id="{uid}-slug" class="font-mono" bind:value={() => typedSlug ?? slugOf(title), (next) => (typedSlug = next)} maxlength={64} aria-describedby={describedBy} aria-invalid={invalid} autocomplete="off" spellcheck={false} />{/snippet}
      </FormField>
      <FormField id="{uid}-about" label="What it is for (optional)">{#snippet children({ describedBy })}<Input id="{uid}-about" bind:value={description} maxlength={1000} aria-describedby={describedBy} />{/snippet}</FormField>
      {#if create.isError}<p role="alert" class="text-body-sm text-destructive">{create.error.message}</p>{/if}
    </form>
    <Sheet.Footer><Button variant="outline" onclick={onClose}>Cancel</Button><Button type="submit" form="{uid}-form" disabled={!enabled || create.isPending}>{create.isPending ? "Creating…" : "Create group"}</Button></Sheet.Footer>
  </Sheet.Content>
</Sheet.Root>
