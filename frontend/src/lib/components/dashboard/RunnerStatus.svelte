<script lang="ts">
  /**
   * The verification runner (the sidecar that checks provider logins before they are stored) as
   * the Overview's reference list: one line per switched-on engine with its state, when it was
   * checked and a manual "Run verification". The fleet band above already says whether the runner
   * is ready and how many engines verify, so a ready runner has no status strip and a healthy line
   * repeats nothing: "OK" is plain text, the last success is named only when it is not the last
   * check, and a badge appears only for a failure or a running check. A runner that cannot verify
   * gets one strip with its state, the consequence and the server's reason.
   *
   * A manual run invalidates the runner query; Refresh and live events re-read it.
   */
  import { resolve } from "$app/paths";
  import { toast } from "svelte-sonner";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Badge } from "#lib/components/ui/badge/index.ts";
  import { StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import Loader2 from "@lucide/svelte/icons/loader-circle";
  import {
    createRunnerStateQuery,
    createRunCodexRunnerMutation,
    createRunClaudeRunnerMutation,
    createRunGrokRunnerMutation,
    createRunKimiRunnerMutation,
    type RunnerEngineStatus,
    type RunnerRunResult,
    type RunnerStatus,
  } from "#lib/api/runner.ts";
  import { ENGINE_META, type Engine } from "#lib/constants/engines.ts";
  import { runnerEngineStatus, runnerToken } from "./runner-state";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { formatDateTime } from "#lib/utils/format.ts";

  type BadgeVariant = "danger" | "warning" | "secondary";

  const state = createRunnerStateQuery();
  const runCodex = createRunCodexRunnerMutation();
  const runClaude = createRunClaudeRunnerMutation();
  const runGrok = createRunGrokRunnerMutation();
  const runKimi = createRunKimiRunnerMutation();
  // The server refuses runner verification for a fleet-disabled engine (409).
  const fleet = useFleetEngines();

  const runner = $derived<RunnerStatus | null>(state.data?.runner ?? null);
  const anyRunning = $derived($fleet.enabled.some((engine) => pending(engine)));

  // Only a runner that cannot verify is called out. Without a runner URL that is the installation's
  // setup (warning); a configured runner that cannot run is a failure. Both block new logins.
  const down = $derived.by<{ label: string; variant: BadgeVariant } | null>(() => {
    if (!runner || (runner.configured && runner.ready)) return null;
    return runner.configured ? { label: "Unavailable", variant: "danger" } : { label: "Not configured", variant: "warning" };
  });

  function mutationFor(engine: Engine) {
    return { codex: runCodex, claude: runClaude, grok: runGrok, kimi: runKimi }[engine];
  }
  const pending = (engine: Engine): boolean => mutationFor(engine).isPending;

  const statusOf = (engine: Engine): RunnerEngineStatus | null => runnerEngineStatus(runner, engine);

  function tokenFor(engine: Engine): string {
    if (pending(engine)) return "running";
    if (!$fleet.isEnabled(engine)) return "disabled";
    return runnerToken(runner, engine);
  }

  // `badge` marks the two states a line shows as a badge; the others are words.
  const TOKENS: Record<string, { label: string; badge?: BadgeVariant; muted?: boolean }> = {
    ok: { label: "OK" },
    fail: { label: "Failed", badge: "danger" },
    unconfigured: { label: "Not configured", muted: true },
    running: { label: "Running", badge: "secondary" },
    disabled: { label: "Disabled fleet-wide", muted: true },
    idle: { label: "Not checked", muted: true },
  };

  const checkedAt = (status: RunnerEngineStatus | null): string | null => status?.last_check ?? status?.last_run ?? null;
  /** The last success, unless it is the check already shown (within a minute of it). */
  function earlierSuccess(status: RunnerEngineStatus | null): string | null {
    const ok = status?.last_ok ?? null;
    const checked = checkedAt(status);
    if (!ok || !checked) return ok;
    const gap = Math.abs(Date.parse(ok) - Date.parse(checked));
    return Number.isFinite(gap) && gap < 60_000 ? null : ok;
  }

  function run(engine: Engine) {
    const label = ENGINE_META[engine].label;
    mutationFor(engine).mutate(undefined, {
      onSuccess: (data: RunnerRunResult) =>
        data.status === "ok"
          ? toast.success(`${label} runner verification ok`)
          : toast.error(data.reason || data.detail || `${label} runner verification failed`),
      onError: (err: Error) => toast.error(err.message || `${label} runner trigger failed`),
    });
  }

  const disabledRun = (engine: Engine) =>
    anyRunning || !runner?.ready || state.isError || state.isPending || !$fleet.isEnabled(engine);
</script>

{#if $fleet.enabled.length === 0}
  <StateBlock state="disabled" message="All engines are disabled fleet-wide" description="Enable an engine to run login verification.">
    {#snippet action()}<Button variant="outline" href={resolve("engines")}>Configure engines</Button>{/snippet}
  </StateBlock>
{:else if state.isPending}
  <StateBlock state="loading" rows={3} />
{:else if state.isError && !runner}
  <StateBlock state="error" cause={state.error} message={`Could not load runner state: ${state.error?.message || "the server returned no reason"}`} onRetry={() => state.refetch()} />
{:else if !runner}
  <StateBlock state="empty" message="No runner status reported" />
{:else}
  <div class="rounded-md border">
    {#if down || state.isError}
      <div class="flex flex-wrap items-center gap-x-3 gap-y-1 border-b px-3 py-2" data-testid="runner-state">
        {#if down}<Badge variant={down.variant}>{down.label}</Badge>{/if}
        {#if state.isError}
          <Badge variant="warning" title={state.error?.message ?? "Runner status may be stale"}>Stale</Badge>
        {/if}
        <span class="min-w-0 flex-1 basis-48 break-words text-body-sm text-muted-foreground">
          {#if down}New logins cannot be stored; verified logins keep serving.{#if runner.detail}{" "}{runner.detail}.{/if}{:else}Showing the last runner state.{/if}
        </span>
        {#if state.isError}
          <Button size="sm" variant="outline" onclick={() => state.refetch()} disabled={state.isFetching}>Retry runner state</Button>
        {/if}
      </div>
    {/if}
    <ul class="divide-y text-body" aria-label="Verification by engine">
      {#each $fleet.enabled as engine (engine)}
        {@const status = statusOf(engine)}
        {@const token = tokenFor(engine)}
        {@const view = TOKENS[token]}
        {@const checked = checkedAt(status)}
        {@const success = earlierSuccess(status)}
        {@const expiry = engine === "claude" ? status?.login_expiry : undefined}
        <li class="flex min-h-10 flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1">
          <span class="flex shrink-0 items-center gap-2 font-medium sm:w-24">
            <span class="h-2 w-2 shrink-0 rounded-full {ENGINE_META[engine].color}" aria-hidden="true"></span>{ENGINE_META[engine].label}
          </span>
          <!-- Healthy is plain text; only a failure or a running check gets a badge (one per line). -->
          {#if view.badge}
            <Badge variant={view.badge}>
              {#if token === "running"}<Loader2 class="mr-1 h-3 w-3 animate-spin" />{/if}{view.label}
            </Badge>
          {:else}
            <span class={cn("text-body", view.muted && "text-muted-foreground")}>{view.label}</span>
          {/if}
          <span class="min-w-0 flex-1 text-body-sm text-muted-foreground max-sm:order-last max-sm:basis-full">
            {#if checked}Checked <Timestamp value={checked} compact />{:else if token !== "idle" && token !== "unconfigured"}Never checked{/if}{#if success}{checked ? " · last" : "Last"} success <Timestamp value={success} compact />{:else if token === "fail" && !status?.last_ok}{" · no success recorded"}{/if}
          </span>
          <Button
            size="sm"
            variant="outline"
            class="max-sm:ml-auto"
            onclick={() => run(engine)}
            disabled={disabledRun(engine)}
            aria-label={pending(engine) ? `Verifying the ${ENGINE_META[engine].label} runner` : `Run verification of the ${ENGINE_META[engine].label} runner`}
          >
            {#if pending(engine)}<Loader2 class="h-4 w-4 animate-spin" />{/if}
            {pending(engine) ? "Verifying…" : "Run verification"}
          </Button>
          {#if status?.last_error && token === "fail"}
            <p class="w-full break-words text-body-sm text-destructive max-sm:order-last">
              {#if status.last_fail}{ENGINE_META[engine].label} runner failed {formatDateTime(status.last_fail)}{:else}{status.last_error}{/if}
            </p>
          {/if}
          {#if expiry?.state === "expired" || expiry?.state === "expiring"}
            <p class={cn("w-full text-body-sm max-sm:order-last", expiry.state === "expired" ? "text-destructive" : "text-warning")}>
              {expiry.state === "expired" ? "Claude login expired" : `Claude login expires in ${expiry.days_remaining} ${expiry.days_remaining === 1 ? "day" : "days"}`}
              {#if expiry.expires_at}(<time datetime={expiry.expires_at}>{formatDateTime(expiry.expires_at)}</time>){/if}.
              Run <code>/login</code> in Claude launched through <code>clx</code>.
            </p>
          {:else if expiry?.state === "unknown"}
            <p class="w-full text-body-sm text-muted-foreground max-sm:order-last">Claude login expiry unknown.</p>
          {/if}
        </li>
      {/each}
    </ul>
  </div>
{/if}
