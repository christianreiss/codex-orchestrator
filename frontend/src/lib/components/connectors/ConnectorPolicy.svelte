<script lang="ts">
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import { api } from "#lib/api/client.ts";
  import type { Config, Policy } from "#lib/api/connectors.ts";
  import { Section } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Checkbox } from "#lib/components/ui/checkbox/index.ts";
  import ScopeEditor from "./ScopeEditor.svelte";
  /** The administrator's connector policy: the ceiling every grant stays under. The page owns the draft for its DraftGuard. */
  let { c, draft = $bindable() }: { c: Config; draft: Policy | null } = $props();
  const client = useQueryClient();
  const save = createMutation(() => ({
    mutationFn: (policy: Policy) => api.put("/admin/connectors/config", policy),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["connectors"] });
      draft = null;
      toast.success("Connector policy saved");
    },
    onError: (e: Error) => {
      toast.error(e.message);
    },
  }));
</script>

<Section
  title="Administrator policy"
  description="Set the maximum permissions. Saving broader policy never expands existing grants."
>
  {#if !draft}<p>
      Connector access is {c.policy.enabled ? "on" : "off"}.
    </p>
    <Button
      class="mt-2"
      variant="outline"
      onclick={() => {
        save.reset();
        draft = structuredClone(c.policy);
      }}>Edit policy</Button
    >{:else}
    <fieldset disabled={save.isPending} class="space-y-4">
      <legend class="font-medium">Policy permissions</legend>
      <label class="flex min-h-10 items-center gap-2"
        ><Checkbox bind:checked={draft.enabled} />Enable
        connector access (switching off revokes all connections)</label
      >
      {#each ["chatgpt", "claude", "grok", "kimi"] as p}<label
          class="flex min-h-10 items-center gap-2"
          ><Checkbox
            bind:checked={
              draft.providers[p as keyof typeof draft.providers]
            }
          />Enable {p}</label
        >{/each}
      <ScopeEditor
        bind:value={draft.ceiling}
        hosts={c.hosts}
        projects={c.projects}
      />
      <div class="mt-4 flex gap-2">
        <Button
          disabled={save.isPending}
          onclick={() =>
            draft && save.mutate(JSON.parse(JSON.stringify(draft)))}
          >{save.isPending ? "Saving policy…" : "Save policy"}</Button
        ><Button
          variant="outline"
          disabled={save.isPending}
          onclick={() => (draft = null)}>Cancel</Button
        >
      </div>
    </fieldset>
    {#if save.error}<p class="text-destructive" role="alert">
        Policy save failed: {save.error.message}. Your draft is
        retained; retry saving.
      </p>{/if}
  {/if}
  {#if save.isSuccess}<p role="status">
      Policy saved and confirmed by the server.
    </p>{/if}
</Section>
