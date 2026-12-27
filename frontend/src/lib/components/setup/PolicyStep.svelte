<script lang="ts">
  /**
   * The operator's own rules for every agent. A complete default policy is installed on every boot, so there
   * is nothing to assemble here: the text is added to it, and nothing is written unless somebody types.
   */
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { agentsApi } from "#lib/api/agents.ts";
  import type { AgentPolicyComposition } from "#lib/api/types.ts";
  import { MoreOptions, StateBlock } from "#lib/components/page/index.ts";
  import { Label } from "#lib/components/ui/label/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { resolve } from "$app/paths";

  const qc = useQueryClient();
  const doc = createQuery(() => ({ queryKey: ["agents", "document"], queryFn: () => agentsApi.get() }));

  const composition = $derived(doc.data?.builder_state ?? null);
  /** The builder's own names, so this list and Library › Agent rules agree. */
  const labels = $derived(new Map((doc.data?.builder_catalog?.modules ?? []).map((item) => [item.id, item.label] as const)));
  const modules = $derived((composition?.enabled_modules ?? []).map((id) => labels.get(id) ?? id.replace(/_/g, " ")));

  let houseRules = $state("");
  let loaded = false;
  $effect(() => {
    const current = composition?.custom_instructions;
    if (!loaded && typeof current === "string") {
      houseRules = current;
      loaded = true;
    }
  });

  let saving = $state(false);
  let failure = $state<string | null>(null);
  export function isBusy(): boolean {
    return saving;
  }
  export function problem(): string | null {
    return failure;
  }

  /** No-ops unless the operator edited the text. */
  export async function persist(): Promise<boolean> {
    failure = null;
    if (!composition || !loaded || houseRules === (composition.custom_instructions ?? "")) return true;
    saving = true;
    try {
      const next: AgentPolicyComposition = { ...composition, custom_instructions: houseRules };
      await agentsApi.store({ composition: next });
      void qc.invalidateQueries({ queryKey: ["agents"] });
      return true;
    } catch (err) {
      failure = err instanceof Error ? err.message : "The policy could not be saved.";
      return false;
    } finally {
      saving = false;
    }
  }
</script>

{#if doc.isError && !doc.data}
  <StateBlock state="error" cause={doc.error} message="Could not load the fleet policy: {doc.error.message}" onRetry={() => void doc.refetch()} />
{:else if doc.isLoading}
  <StateBlock state="loading" rows={3} message="Loading the fleet policy" />
{:else}
  <div class="space-y-4">
    <div class="space-y-1.5">
      <Label for="setup-house-rules">House rules (optional)</Label>
      <Textarea id="setup-house-rules" data-first class="h-40 text-body" placeholder="Deploy conventions, naming, which environments are off limits." bind:value={houseRules} />
    </div>
    {#if modules.length > 0}
      <MoreOptions label="What it already covers" summary="{modules.length} modules">
        <ul class="columns-1 gap-6 space-y-1 text-body-sm text-muted-foreground sm:columns-2">{#each modules as label (label)}<li>{label}</li>{/each}</ul>
        <p class="text-body-sm text-muted-foreground">Edit it any time under <a href={resolve("library/agent-rules")} class="link">Library › Agent rules</a>.</p>
      </MoreOptions>
    {/if}
  </div>
{/if}
