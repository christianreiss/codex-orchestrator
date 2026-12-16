<script lang="ts">
  /**
   * The credential check on the Overview, as the last of the Fleet figures (`#runner`): only whether
   * the check service (the runner sidecar that checks a credential with the provider before it is
   * stored) runs. Ready is a plain word; a runner that cannot verify gets its state, and the
   * consequence and the server's reason stay visible under it. Coloured only for an operator who can
   * fix it (`settings.manage`, D-8). Each engine's result and the Claude sign-in expiry live on
   * Accounts, where they can be repaired (operator decision D-9, 2026-12-14). One fleet action, the
   * refresh button beside the word, checks every switched-on engine in turn and reports each result
   * as a toast; it needs auth.manage.
   *
   * A manual run invalidates the runner query; Refresh and live events re-read it.
   */
  import { resolve } from "$app/paths";
  import { toast } from "svelte-sonner";
  import { authStore } from "#lib/stores/auth.ts";
  import { readOnlyReason } from "#lib/auth/capabilities.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Skeleton } from "#lib/components/ui/skeleton/index.ts";
  import { Figure } from "#lib/components/page/index.ts";
  import { accessDenied } from "#lib/api/access-denied.ts";
  import { InfoIcon } from "#lib/verdict/tone-icons.ts";
  import RefreshCw from "@lucide/svelte/icons/refresh-cw";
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
  import { NEEDS_YOU_ACTION } from "./needs-you";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { cn } from "#lib/utils/cn.ts";

  const runnerQuery = createRunnerStateQuery();
  const runCodex = createRunCodexRunnerMutation();
  const runClaude = createRunClaudeRunnerMutation();
  const runGrok = createRunGrokRunnerMutation();
  const runKimi = createRunKimiRunnerMutation();
  // The server refuses runner verification for a fleet-disabled engine (409).
  const fleet = useFleetEngines();
  const auth = $derived($authStore);

  const runner = $derived<RunnerStatus | null>(runnerQuery.data?.runner ?? null);
  const health = $derived(runnerHealth(runner));
  const noEngines = $derived($fleet.known && $fleet.enabled.length === 0);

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

  // The check route needs auth.manage; without it the button stays, inert, and says why.
  const canRun = $derived(auth.can("auth.manage"));
  const busy = $derived(anyRunning || runningAll);
  const offReason = $derived(!canRun ? readOnlyReason("auth.manage") : !runner?.ready ? "The credential check service cannot run a check now." : undefined);

  const WORD = { ready: "Ready", unconfigured: "Not configured", unavailable: "Unavailable", none: "No status reported" } as const;
  // Coloured only for an operator who can fix it (D-8); for the others the word alone says it.
  const tone = $derived(!auth.can(NEEDS_YOU_ACTION.runner) ? "" : health === "unavailable" ? "text-destructive" : health === "unconfigured" ? "text-warning" : "");
  const figState = $derived(runner ? "ok" : runnerQuery.isError ? (accessDenied(runnerQuery.error) ? "denied" : "error") : runnerQuery.isPending ? "pending" : "ok");
</script>

<Figure id="runner" label="Credential check" testId="health-runner" state={figState}>
    {#if figState === "pending"}
      <span role="status" aria-label="Loading credential check"><Skeleton class="h-6 w-16" /></span>
    {:else if figState === "error"}
      <span class="text-muted-foreground" data-testid="figure">—<span class="sr-only"> (could not load)</span></span>
    {:else if figState === "denied"}
      <span class="text-body font-medium" data-testid="state-word">No access</span>
    {:else}
      <a href={noEngines ? resolve("engines") : resolve("accounts")} class={cn("rounded text-body font-medium underline-offset-2 outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:items-center", tone)} data-testid="state-word">{WORD[health]}</a>
    {/if}
    {#snippet action()}
      {#if runner && !noEngines}
        <Button variant="ghost" size="icon" class="h-7 w-7 text-muted-foreground hover:text-foreground pointer-coarse:h-11 pointer-coarse:w-11" onclick={runAll}
          disabled={!!offReason || busy} aria-disabled={!!offReason || busy}
          title={offReason ?? "Checks each switched-on engine's credential with the provider, one after the other"}
          aria-label={busy ? "Checking credentials" : "Run credential check for every engine"}>
          <RefreshCw class={cn("h-4 w-4", busy && "animate-spin motion-reduce:animate-none")} aria-hidden="true" />
        </Button>
      {/if}
    {/snippet}
    {#snippet extra()}
      {#if figState === "error"}
        <dd class="flex max-w-sm flex-wrap items-center gap-2 text-caption text-warning" role="alert" data-testid="runner-error">
          Could not load runner state: {runnerQuery.error?.message || "the server returned no reason"}
          <Button size="sm" variant="outline" onclick={() => runnerQuery.refetch()} disabled={runnerQuery.isFetching}>Retry</Button>
        </dd>
      {:else if runner && health !== "ready"}
        <!-- Both block storing new credentials: the consequence stays visible beside the word (ACC-1). -->
        <dd class="max-w-sm break-words text-caption text-muted-foreground" data-testid="runner-detail">
          New credentials cannot be stored; credentials already checked keep serving.{#if runner.detail}{" "}{runner.detail.replace(/[.\s]+$/, "")}.{/if}
        </dd>
      {/if}
      {#if runner && runnerQuery.isError}
        <dd class="flex flex-wrap items-center gap-2 text-caption text-muted-foreground" role="status" data-testid="runner-stale">
          <InfoIcon class="h-3.5 w-3.5 shrink-0" aria-hidden="true" data-glyph="info" />
          Last known; the credential check did not refresh.
          <Button size="sm" variant="outline" onclick={() => runnerQuery.refetch()} disabled={runnerQuery.isFetching}>Retry runner state</Button>
        </dd>
      {/if}
    {/snippet}
</Figure>
