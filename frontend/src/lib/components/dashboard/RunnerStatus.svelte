<script lang="ts">
  /**
   * The credential check (the runner sidecar that checks a stored credential with the provider
   * before it is stored) as the Overview's reference list: one line per switched-on engine with
   * its state and when it was checked ("Checked 15 min ago", "Not checked yet"). One fleet action,
   * "Run credential check", checks every switched-on engine in turn; a single engine is checked from
   * its row's menu ("Check Codex now"), so the section has one button, not one per engine (review 2,
   * P2-4). An account's own sign-in state is a different thing and lives in Accounts. The fleet band above already says whether the runner
   * is ready and how many engines verify, so a ready runner has no status strip and a healthy line
   * repeats nothing: "OK" is plain text, the last success is named only when it is not the last
   * check, and a badge appears only for a failure or a running check. A runner that cannot verify
   * gets one strip with its state, the consequence and the server's reason.
   *
   * A manual run invalidates the runner query; Refresh and live events re-read it.
   */
  import { resolve } from "$app/paths";
  import { toast } from "svelte-sonner";
  import { authStore } from "#lib/stores/auth.ts";
  import { readOnlyReason } from "#lib/auth/capabilities.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Badge } from "#lib/components/ui/badge/index.ts";
  import { StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import Loader2 from "@lucide/svelte/icons/loader-circle";
  import MoreHorizontal from "@lucide/svelte/icons/ellipsis";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.ts";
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
  import { runnerCheckedAt, runnerEngineStatus, runnerToken } from "./runner-state";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { formatDateTime } from "#lib/utils/format.ts";

  type BadgeVariant = "danger" | "warning" | "secondary";

  const runnerQuery = createRunnerStateQuery();
  const runCodex = createRunCodexRunnerMutation();
  const runClaude = createRunClaudeRunnerMutation();
  const runGrok = createRunGrokRunnerMutation();
  const runKimi = createRunKimiRunnerMutation();
  // The server refuses runner verification for a fleet-disabled engine (409).
  const fleet = useFleetEngines();

  const runner = $derived<RunnerStatus | null>(runnerQuery.data?.runner ?? null);
  const anyRunning = $derived($fleet.enabled.some((engine) => pending(engine)));

  // Only a runner that cannot verify is called out. Without a runner URL that is the installation's
  // setup (warning); a configured runner that cannot run is a failure. Both block storing new credentials.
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
    idle: { label: "Not checked yet", muted: true },
  };

  /** The time a row's verdict stands on: a failure's own time, otherwise the newest check. */
  const checkedAt = (status: RunnerEngineStatus | null, token: string): string | null =>
    (token === "fail" ? status?.last_fail : null) ?? status?.last_check ?? status?.last_run ?? runnerCheckedAt(status);
  /** The last success, unless it is the check already shown (within a minute of it). */
  function earlierSuccess(status: RunnerEngineStatus | null, token: string): string | null {
    const ok = status?.last_ok ?? null;
    const checked = checkedAt(status, token);
    if (!ok || !checked) return ok;
    const gap = Math.abs(Date.parse(ok) - Date.parse(checked));
    return Number.isFinite(gap) && gap < 60_000 ? null : ok;
  }

  function report(engine: Engine, data: RunnerRunResult): void {
    const label = ENGINE_META[engine].label;
    if (data.status === "ok") toast.success(`${label} credential check ok`);
    else toast.error(data.reason || data.detail || `${label} credential check failed`);
  }

  function run(engine: Engine) {
    const label = ENGINE_META[engine].label;
    mutationFor(engine).mutate(undefined, {
      onSuccess: (data: RunnerRunResult) => report(engine, data),
      onError: (err: Error) => toast.error(err.message || `${label} credential check could not start`),
    });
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
  const disabledRun = (engine: Engine) =>
    !canRun || anyRunning || runningAll || !runner?.ready || runnerQuery.isError || runnerQuery.isPending || !$fleet.isEnabled(engine);
  const disabledAll = $derived(!canRun || anyRunning || runningAll || !runner?.ready || runnerQuery.isError || runnerQuery.isPending);
</script>

{#if $fleet.enabled.length === 0}
  <StateBlock state="disabled" message="All engines are disabled fleet-wide" description="Enable an engine to run a credential check.">
    {#snippet action()}<Button variant="outline" href={resolve("engines")}>Configure engines</Button>{/snippet}
  </StateBlock>
{:else if runnerQuery.isPending}
  <StateBlock state="loading" rows={3} />
{:else if runnerQuery.isError && !runner}
  <StateBlock state="error" cause={runnerQuery.error} message={`Could not load runner state: ${runnerQuery.error?.message || "the server returned no reason"}`} onRetry={() => runnerQuery.refetch()} />
{:else if !runner}
  <StateBlock state="empty" message="No runner status reported" />
{:else}
  <div class="mb-2 flex justify-end">
    <Button size="sm" variant="outline" class="pointer-coarse:min-h-11" onclick={runAll} disabled={disabledAll}
      title={canRun ? "Checks each switched-on engine's credential with the provider, one after the other" : readOnlyReason("auth.manage")}
      aria-label={runningAll || anyRunning ? "Checking credentials" : "Run credential check for every engine"}>
      {#if runningAll || anyRunning}<Loader2 class="h-4 w-4 animate-spin" />{/if}
      {runningAll || anyRunning ? "Checking…" : "Run credential check"}
    </Button>
  </div>
  <div class="rounded-md border">
    {#if down || runnerQuery.isError}
      <div class="flex flex-wrap items-center gap-x-3 gap-y-1 border-b px-3 py-2" data-testid="runner-state">
        {#if down}<Badge variant={down.variant}>{down.label}</Badge>{/if}
        {#if runnerQuery.isError}
          <Badge variant="warning" title={runnerQuery.error?.message ?? "Runner status may be stale"}>Stale</Badge>
        {/if}
        <span class="min-w-0 flex-1 basis-48 break-words text-body-sm text-muted-foreground">
          {#if down}New credentials cannot be stored; credentials already checked keep serving.{#if runner.detail}{" "}{runner.detail}.{/if}{:else}Showing the last runner state.{/if}
        </span>
        {#if runnerQuery.isError}
          <Button size="sm" variant="outline" onclick={() => runnerQuery.refetch()} disabled={runnerQuery.isFetching}>Retry runner state</Button>
        {/if}
      </div>
    {/if}
    <ul class="divide-y text-body" aria-label="Credential check by engine">
      {#each $fleet.enabled as engine (engine)}
        {@const status = statusOf(engine)}
        {@const token = tokenFor(engine)}
        {@const view = TOKENS[token]}
        {@const checked = checkedAt(status, token)}
        {@const success = earlierSuccess(status, token)}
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
            {#if token === "ok" || token === "fail"}{#if checked}Checked <Timestamp value={checked} compact />{:else}Time not recorded{/if}{/if}{#if success}{token === "ok" || token === "fail" ? " · last" : "Last"} success <Timestamp value={success} compact />{:else if token === "fail" && !status?.last_ok}{" · no success recorded"}{/if}
          </span>
          <!-- One engine is checked from its row's menu; the section's one button checks them all (P2-4). -->
          <DropdownMenu.Root>
            <DropdownMenu.Trigger>
              {#snippet child({ props })}
                <Button {...props} variant="ghost" size="icon" class="h-8 w-8 shrink-0 max-sm:ml-auto pointer-coarse:size-11"
                  aria-label={`More for the ${ENGINE_META[engine].label} credential check`}>
                  <MoreHorizontal class="size-4" />
                </Button>
              {/snippet}
            </DropdownMenu.Trigger>
            <DropdownMenu.Content align="end">
              <DropdownMenu.Item onSelect={() => run(engine)} disabled={disabledRun(engine)}
                title={canRun ? undefined : readOnlyReason("auth.manage")}>
                Check {ENGINE_META[engine].label} now
              </DropdownMenu.Item>
            </DropdownMenu.Content>
          </DropdownMenu.Root>
          <!-- The server names the failing account and the provider's reason; the time is beside "Checked". -->
          {#if status?.last_error && token === "fail"}
            <p class="w-full break-words text-body-sm text-destructive max-sm:order-last">{status.last_error}</p>
          {/if}
          {#if expiry?.state === "expired" || expiry?.state === "expiring"}
            <p class={cn("w-full text-body-sm max-sm:order-last", expiry.state === "expired" ? "text-destructive" : "text-warning")}>
              {expiry.state === "expired" ? "Claude sign-in expired" : `Claude sign-in expires in ${expiry.days_remaining} ${expiry.days_remaining === 1 ? "day" : "days"}`}
              {#if expiry.expires_at}(<time datetime={expiry.expires_at}>{formatDateTime(expiry.expires_at)}</time>){/if}.
              Run <code>/login</code> in Claude launched through <code>clx</code>.
            </p>
          {:else if expiry?.state === "unknown"}
            <p class="w-full text-body-sm text-muted-foreground max-sm:order-last">Claude sign-in expiry unknown.</p>
          {/if}
        </li>
      {/each}
    </ul>
  </div>
{/if}
