<script lang="ts">
  /**
   * The credential check on the Overview: only whether the check service (the runner sidecar that
   * checks a credential with the provider before it is stored) runs. Ready is a plain word; a runner
   * that cannot verify gets its state, the consequence and the server's reason. Each engine's
   * result and the Claude sign-in expiry live on Accounts, where they can be repaired (operator
   * decision D-9, 2026-12-14; OVERVIEW-06, OVERVIEW-07). One fleet action, "Run credential check",
   * checks every switched-on engine in turn and reports each result as a toast; it needs auth.manage.
   *
   * A manual run invalidates the runner query; Refresh and live events re-read it.
   */
  import { resolve } from "$app/paths";
  import { toast } from "svelte-sonner";
  import { authStore } from "#lib/stores/auth.ts";
  import { readOnlyReason } from "#lib/auth/capabilities.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Badge } from "#lib/components/ui/badge/index.ts";
  import { StateBlock } from "#lib/components/page/index.ts";
  import Loader2 from "@lucide/svelte/icons/loader-circle";
  import {
    createRunnerStateQuery,
    createRunCodexRunnerMutation,
    createRunClaudeRunnerMutation,
    createRunGrokRunnerMutation,
    createRunKimiRunnerMutation,
    type RunnerRunResult,
    type RunnerStatus,
  } from "#lib/api/runner.ts";
  import { ENGINE_META, type Engine } from "#lib/constants/engines.ts";
  import { runnerHealth } from "./runner-state";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";

  const runnerQuery = createRunnerStateQuery();
  const runCodex = createRunCodexRunnerMutation();
  const runClaude = createRunClaudeRunnerMutation();
  const runGrok = createRunGrokRunnerMutation();
  const runKimi = createRunKimiRunnerMutation();
  // The server refuses runner verification for a fleet-disabled engine (409).
  const fleet = useFleetEngines();

  const runner = $derived<RunnerStatus | null>(runnerQuery.data?.runner ?? null);
  const health = $derived(runnerHealth(runner));

  function mutationFor(engine: Engine) {
    return { codex: runCodex, claude: runClaude, grok: runGrok, kimi: runKimi }[engine];
  }
  const anyRunning = $derived($fleet.enabled.some((engine) => mutationFor(engine).isPending));

  function report(engine: Engine, data: RunnerRunResult): void {
    const label = ENGINE_META[engine].label;
    if (data.status === "ok") toast.success(`${label} credential check ok`);
    else toast.error(data.reason || data.detail || `${label} credential check failed`);
  }

  /** The fleet action: every switched-on engine, one after the other (the runner checks one at a time). */
  let runningAll = $state(false);
  async function runAll(): Promise<void> {
    runningAll = true;
    try {
      for (const engine of [...$fleet.enabled]) {
        try { report(engine, await mutationFor(engine).mutateAsync(undefined)); }
        catch (err) { toast.error((err as Error).message || `${ENGINE_META[engine].label} credential check could not start`); }
      }
    } finally { runningAll = false; }
  }

  // The check route needs auth.manage; without it the button is off and says why.
  const canRun = $derived($authStore.can("auth.manage"));
  const disabledAll = $derived(!canRun || anyRunning || runningAll || !runner?.ready || runnerQuery.isError || runnerQuery.isPending);
</script>

{#if $fleet.enabled.length === 0}
  <StateBlock state="disabled" message="All engines are disabled fleet-wide" description="Enable an engine to run a credential check.">
    {#snippet action()}<Button variant="outline" href={resolve("engines")}>Configure engines</Button>{/snippet}
  </StateBlock>
{:else if runnerQuery.isPending}
  <StateBlock state="loading" rows={1} />
{:else if runnerQuery.isError && !runner}
  <StateBlock state="error" cause={runnerQuery.error} message={`Could not load runner state: ${runnerQuery.error?.message || "the server returned no reason"}`} onRetry={() => runnerQuery.refetch()} />
{:else if !runner}
  <StateBlock state="empty" message="No runner status reported" />
{:else}
  <div class="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border px-3 py-2" data-testid="runner-state">
    {#if health === "ready"}
      <span class="text-body font-medium">Ready</span>
    {:else}
      <!-- Without a runner URL it is the installation's setup (warning); a configured runner that cannot run is a failure. Both block storing new credentials. -->
      <Badge variant={health === "unavailable" ? "danger" : "warning"}>{health === "unavailable" ? "Unavailable" : "Not configured"}</Badge>
    {/if}
    {#if runnerQuery.isError}
      <Badge variant="warning" title={runnerQuery.error?.message ?? "Runner status may be stale"}>Stale</Badge>
    {/if}
    <span class="min-w-0 flex-1 basis-48 break-words text-body-sm text-muted-foreground">
      {#if health !== "ready"}New credentials cannot be stored; credentials already checked keep serving.{#if runner.detail}{" "}{runner.detail.replace(/[.\s]+$/, "")}.{/if}
      {:else if runnerQuery.isError}Showing the last runner state.
      {:else}Each engine's result is on <a class="underline underline-offset-2 hover:text-foreground" href={resolve("accounts")}>Accounts</a>.{/if}
    </span>
    {#if runnerQuery.isError}
      <Button size="sm" variant="outline" onclick={() => runnerQuery.refetch()} disabled={runnerQuery.isFetching}>Retry runner state</Button>
    {/if}
    <Button size="sm" variant="outline" class="pointer-coarse:min-h-11" onclick={runAll} disabled={disabledAll}
      title={canRun ? "Checks each switched-on engine's credential with the provider, one after the other" : readOnlyReason("auth.manage")}
      aria-label={runningAll || anyRunning ? "Checking credentials" : "Run credential check for every engine"}>
      {#if runningAll || anyRunning}<Loader2 class="h-4 w-4 animate-spin" />{/if}
      {runningAll || anyRunning ? "Checking…" : "Run credential check"}
    </Button>
  </div>
{/if}
