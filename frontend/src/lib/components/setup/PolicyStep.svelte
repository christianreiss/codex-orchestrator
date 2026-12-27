<script lang="ts">
  /**
   * The operator's own rules for every agent. Complete standard rules are installed on every boot, so there
   * is nothing to assemble here: the text is added to them, and nothing is written unless somebody types.
   * Rules that were written by hand have no such place, so the step only says where they are changed.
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
  const parts = $derived((composition?.enabled_modules ?? []).map((id) => labels.get(id) ?? id.replace(/_/g, " ")));

  const stored = $derived(composition?.custom_instructions ?? "");
  /** What the operator typed; `null` follows the server. */
  let typed = $state<string | null>(null);

  let saving = $state(false);
  let failure = $state<string | null>(null);
  export function isBusy(): boolean {
    return saving;
  }
  export function problem(): string | null {
    return failure;
  }
  export function hasPendingInput(): boolean {
    return typed !== null && typed !== stored;
  }
  export function byHand(): boolean {
    return doc.data !== undefined && !composition;
  }

  /** No-ops unless the operator edited the text. */
  export async function persist(): Promise<boolean> {
    failure = null;
    if (!composition || typed === null || typed === stored) return true;
    saving = true;
    try {
      const next: AgentPolicyComposition = { ...composition, custom_instructions: typed };
      await agentsApi.store({ composition: next });
      void qc.invalidateQueries({ queryKey: ["agents"] });
      return true;
    } catch (err) {
      failure = err instanceof Error ? err.message : "The agent rules could not be saved.";
      return false;
    } finally {
      saving = false;
    }
  }
</script>

{#if doc.isError && !doc.data}
  <StateBlock state="error" cause={doc.error} message="Could not load the agent rules: {doc.error.message}" onRetry={() => void doc.refetch()} />
{:else if !doc.data}
  <StateBlock state="loading" rows={3} message="Loading the agent rules" />
{:else if !composition}
  <p class="text-body">Change them under <a href={resolve("library/agent-rules")} class="link">Library › Agent rules</a>.</p>
{:else}
  <div class="space-y-4">
    <div class="space-y-1.5">
      <Label for="setup-custom-instructions">Custom instructions (optional)</Label>
      <Textarea id="setup-custom-instructions" data-first class="h-40 text-body" placeholder="Deploy conventions, naming, which environments are off limits." bind:value={() => typed ?? stored, (next) => (typed = next ?? "")} />
    </div>
    {#if parts.length > 0}
      <MoreOptions label="What is already covered" summary="{parts.length} parts">
        <ul class="columns-1 gap-6 space-y-1 text-body-sm text-muted-foreground sm:columns-2">{#each parts as label (label)}<li>{label}</li>{/each}</ul>
        <p class="text-body-sm text-muted-foreground">Edit them any time under <a href={resolve("library/agent-rules")} class="link">Library › Agent rules</a>.</p>
      </MoreOptions>
    {/if}
  </div>
{/if}
