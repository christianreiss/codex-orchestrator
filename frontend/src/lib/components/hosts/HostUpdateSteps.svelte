<script lang="ts">
  /**
   * A host's latest cxx self-update as `LiveSteps` (LIVE-1): drawn from the phases the host's cxx
   * reported, and for no host whose cxx predates the reports. A finished update is one calm muted
   * line (C1); a failure shows its reason and is the only thing that warns.
   * `compact` is the one-line form for a row of the host list, shown only while the update runs or failed.
   */
  import { LiveSteps, Timestamp } from "#lib/components/page/index.ts";
  import type { CxxUpdateView } from "#lib/api/types.ts";
  import { cxxUpdateDoneText, cxxUpdateKind, cxxUpdateSteps } from "./cxx-update-steps.ts";

  let { update, host, compact = false }: { update: CxxUpdateView | null | undefined; host: string; compact?: boolean } = $props();
  const kind = $derived(update ? cxxUpdateKind(update) : null);
  const steps = $derived(update ? cxxUpdateSteps(update) : []);
</script>

{#if update && kind}
  {#if kind === "done"}
    {#if !compact}
      <p class="text-body-sm text-muted-foreground" data-testid="host-update-done">
        {cxxUpdateDoneText(update)}{#if update.reached.swapped}{" · "}<Timestamp value={update.reached.swapped} />{/if}
      </p>
    {/if}
  {:else}
    <div class={compact ? "mt-1" : ""} data-testid="host-update-steps" data-kind={kind}>
      {#if !compact}
        <p class="mb-1 text-body-sm font-medium">cxx update to {update.target_version}</p>
      {/if}
      <LiveSteps {steps} {compact} label={`cxx update on ${host}`} announce={!compact} />
    </div>
  {/if}
{/if}
