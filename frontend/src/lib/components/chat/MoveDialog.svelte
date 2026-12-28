<script lang="ts">
  /** Which project a conversation belongs to. */
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { Button } from "#lib/components/ui/button/index.ts";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { chatApi, chatKeys, type Conversation } from "#lib/api/chat.ts";

  let { open = $bindable(), conversation }: { open: boolean; conversation: Conversation | null } = $props();
  const qc = useQueryClient();
  const projects = createQuery(() => ({ queryKey: chatKeys.projects, queryFn: chatApi.projects, enabled: open }));
  let picked = $state<string | null>(null);
  let busy = $state(false);
  let problem = $state("");
  $effect(() => { if (open) { picked = null; problem = ""; } });
  const value = $derived(picked ?? conversation?.project_id ?? "");

  async function move(event: Event) {
    event.preventDefault();
    busy = true;
    problem = "";
    try {
      await chatApi.update(conversation!.id, { project_id: value || null });
      open = false;
      await qc.invalidateQueries({ queryKey: chatKeys.all });
    } catch (cause) {
      problem = `Not moved: ${cause instanceof Error ? cause.message : "the server refused"}`;
    }
    busy = false;
  }
</script>

<Dialog.Root bind:open>
  <Dialog.Content size="sm">
    <Dialog.Header>
      <Dialog.Title>Move to project</Dialog.Title>
      <Dialog.Description class="break-words">{conversation?.title || "New chat"}</Dialog.Description>
    </Dialog.Header>
    <form onsubmit={move} class="space-y-4" novalidate>
      {#if projects.isError}<p class="text-body-sm text-destructive" role="alert">Could not load the projects.</p>{/if}
      <SimpleSelect aria-label="Project" class="w-full" {value} onValueChange={(next) => (picked = next)}
        options={[{ value: "", label: "No project" }, ...(projects.data?.projects ?? []).map((p) => ({ value: p.id, label: p.name }))]} />
      {#if problem}<p class="text-body-sm text-destructive" role="alert">{problem}</p>{/if}
      <Dialog.Footer>
        <Button type="button" variant="outline" onclick={() => (open = false)}>Cancel</Button>
        <Button type="submit" disabled={busy || !projects.data}>Move</Button>
      </Dialog.Footer>
    </form>
  </Dialog.Content>
</Dialog.Root>
