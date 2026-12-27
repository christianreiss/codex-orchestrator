<script lang="ts">
  /** Adds text to the end of a fleet-wide memory without touching the rest, even while an agent writes to it. */
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import { memoriesApi, memoriesKeys, type MemoryRecord } from "#lib/api/memories.ts";
  import DraftGuard from "#lib/components/page/DraftGuard.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { askDiscard } from "#lib/utils/discard.svelte.ts";
  import { focusInvalid } from "#lib/utils/first-focus.ts";

  let { open = $bindable(), memory }: { open: boolean; memory: MemoryRecord | null } = $props();
  const qc = useQueryClient();
  let content = $state("");
  let asked = $state(false);

  const append = createMutation(() => ({
    mutationFn: () => memoriesApi.append(memory!.record_id, content),
    meta: { inlineError: true },
    onSuccess: ({ memory: stored }) => {
      toast.success("Text added");
      qc.setQueryData(memoriesKeys.detail(stored.scope, stored.record_id), { status: "ok", memory: stored });
      void qc.invalidateQueries({ queryKey: memoriesKeys.all });
      content = "";
      asked = false;
      open = false;
    },
  }));

  function add(event: SubmitEvent) {
    event.preventDefault();
    asked = true;
    if (content.trim()) append.mutate();
    else void focusInvalid(event.currentTarget as HTMLFormElement);
  }

  async function requestOpen(next: boolean) {
    if (!next && (append.isPending || (content.trim() && !(await askDiscard("Discard the text you wrote?"))))) return;
    if (!next) { content = ""; asked = false; append.reset(); }
    open = next;
  }
</script>

<DraftGuard dirty={open && !!content.trim()} />
<Dialog.Root bind:open={() => open, requestOpen}>
  <Dialog.Content size="lg">
    <form class="space-y-4" novalidate onsubmit={add}>
      <Dialog.Header>
        <Dialog.Title>Add to {memory?.title || memory?.id || "this memory"}</Dialog.Title>
      </Dialog.Header>
      <FormField id="append-memory-content" label="Text" hint="It goes to the end; what is there stays as it is." error={asked && !content.trim() ? "Write the text to add." : undefined}>
        {#snippet children(field)}<Textarea id="append-memory-content" disabled={append.isPending} bind:value={content} rows={8} class="font-mono text-body-sm" spellcheck={false} aria-describedby={field.describedBy} aria-invalid={field.invalid} />{/snippet}
      </FormField>
      {#if append.error}<p role="alert" class="text-body-sm text-destructive">{append.error.message} Your text is still here. Look at the memory before you add it again.</p>{/if}
      <Dialog.Footer>
        <Button type="button" variant="outline" onclick={() => requestOpen(false)} disabled={append.isPending}>Cancel</Button>
        <Button type="submit" disabled={append.isPending}>{append.isPending ? "Adding…" : "Add text"}</Button>
      </Dialog.Footer>
    </form>
  </Dialog.Content>
</Dialog.Root>
