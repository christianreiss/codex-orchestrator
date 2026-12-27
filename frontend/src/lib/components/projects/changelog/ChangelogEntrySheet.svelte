<script lang="ts">
  /** Write or correct one changelog entry: what was done, why, and its kind; its card and tags on demand. The event log keeps every earlier version. */
  import { untrack } from "svelte";
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import { DraftGuard, MoreOptions, SaveState } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { CHANGELOG_KINDS, createChangelogEntry, projectKeys, updateChangelogEntry, type ChangelogEntry } from "#lib/api/projects.ts";
  import { CardNames } from "../card-names.svelte.ts";
  import { askDiscard } from "#lib/utils/discard.svelte.ts";
  import { kindWord } from "./changelog-text.ts";

  type Props = {
    open: boolean;
    slug: string;
    /** The entry to correct; null writes a new one. */
    entry: ChangelogEntry | null;
    /** The card a new entry belongs to. */
    cardId?: string | null;
  };
  let { open = $bindable(), slug, entry, cardId = null }: Props = $props();

  const qc = useQueryClient();
  const cards = new CardNames(() => (open ? slug : ""));
  let title = $state("");
  let kind = $state("change");
  let body = $state("");
  let tags = $state("");
  let card = $state("");
  let initial = $state("");
  let titleError = $state<string>();
  let more = $state(false);

  const draft = () => JSON.stringify([title, kind, body, tags, card]);
  const dirty = $derived(open && draft() !== initial);
  /** The chosen card stays selectable although it is not on the first page. */
  const cardOptions = $derived([
    { value: "", label: "No card" },
    ...(card && !cards.active.some((option) => option.id === card) ? [{ value: card, label: cards.name(card) ?? `Card ${card.slice(0, 8)}` }] : []),
    ...cards.active.map((option) => ({ value: option.id, label: `#${option.number} ${option.title}` })),
  ]);

  $effect(() => {
    if (!open) return;
    title = entry?.title ?? "";
    kind = entry?.kind ?? "change";
    body = entry?.body ?? "";
    tags = (entry?.tags ?? []).join(", ");
    card = entry?.card_id ?? cardId ?? "";
    more = untrack(() => !!(card || tags));
    titleError = undefined;
    initial = untrack(draft);
  });

  const save = createMutation(() => ({
    meta: { inlineError: true },
    mutationFn: () => {
      const payload = { title: title.trim(), kind, body, tags: tags.split(",").map((tag) => tag.trim()).filter(Boolean), card_id: card || null };
      return entry ? updateChangelogEntry(slug, entry.id, payload) : createChangelogEntry(slug, payload);
    },
    onSuccess: () => {
      toast.success(entry ? "Changelog entry updated" : "Changelog entry added");
      void qc.invalidateQueries({ queryKey: ["project", slug, "changelog"] });
      void qc.invalidateQueries({ queryKey: ["projects", "changelog"] });
      void qc.invalidateQueries({ queryKey: projectKeys.changes(slug) });
      initial = draft();
      open = false;
    },
  }));

  async function setOpen(next: boolean) {
    if (!next && (save.isPending || (dirty && !(await askDiscard("Discard your changes to this entry?"))))) return;
    if (!next) save.reset();
    open = next;
  }
  function submit(event: SubmitEvent) {
    event.preventDefault();
    titleError = title.trim() ? undefined : "Say in one line what was done.";
    if (titleError) document.getElementById("changelog-title")?.focus();
    else if (!save.isPending) save.mutate();
  }
</script>

<DraftGuard {dirty} />
<Sheet.Root bind:open={() => open, setOpen}>
  <Sheet.Content side="right" class="flex w-full flex-col sm:max-w-xl">
    <Sheet.Header>
      <Sheet.Title>{entry ? "Edit changelog entry" : "New changelog entry"}</Sheet.Title>
      <Sheet.Description class="sr-only">{entry ? `Entry #${entry.id} in ${slug}` : `What changed in ${slug} and why`}</Sheet.Description>
    </Sheet.Header>
    <form id="changelog-entry" class="flex flex-1 flex-col gap-5" onsubmit={submit} novalidate>
      <FormField id="changelog-title" label="Title" error={titleError} required>
        {#snippet children(control)}<Input id="changelog-title" bind:value={title} maxlength={300} autocomplete="off" aria-describedby={control.describedBy} aria-invalid={control.invalid} />{/snippet}
      </FormField>
      <FormField id="changelog-body" label="What changed and why" hint="Markdown, up to 16 KiB">
        {#snippet children(control)}<Textarea id="changelog-body" class="field-sizing-content min-h-40" bind:value={body} aria-describedby={control.describedBy} />{/snippet}
      </FormField>
      <FormField id="changelog-kind" label="Kind">
        {#snippet children()}<SimpleSelect id="changelog-kind" class="w-44" bind:value={kind} options={CHANGELOG_KINDS.map((option) => ({ value: option, label: kindWord(option) }))} />{/snippet}
      </FormField>
      <MoreOptions bind:open={more}>
        <FormField id="changelog-card" label="Card">
          {#snippet children()}<SimpleSelect id="changelog-card" class="w-full" bind:value={card} options={cardOptions} />{/snippet}
        </FormField>
        <FormField id="changelog-tags" label="Tags" hint="Separated by commas">
          {#snippet children(control)}<Input id="changelog-tags" bind:value={tags} autocomplete="off" aria-describedby={control.describedBy} />{/snippet}
        </FormField>
      </MoreOptions>
      {#if save.isError}<SaveState error={save.error} />{/if}
    </form>
    <Sheet.Footer>
      <Button variant="outline" onclick={() => void setOpen(false)}>Cancel</Button>
      <Button type="submit" form="changelog-entry" disabled={save.isPending}>{save.isPending ? "Saving…" : entry ? "Save entry" : "Add entry"}</Button>
    </Sheet.Footer>
  </Sheet.Content>
</Sheet.Root>
