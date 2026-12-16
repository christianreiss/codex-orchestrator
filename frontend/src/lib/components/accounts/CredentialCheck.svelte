<script lang="ts">
  /**
   * The engine's credential check as figures of the engine's summary row (D-9; a `Figure` each): the server's verdict on the engine's serving credential ("OK" plain, "Failed"
   * in danger with the server's reason and time, anything else muted), a refresh button "Check <Engine> now" for
   * `auth.manage` (disabled with the reason otherwise), and for Claude the sign-in's expiry when it needs the operator, with the console
   * sign-in as its remedy. Read with `admin.read` (`GET /admin/runner`); without it, or while the
   * read fails, the item is left out (the Overview owns the check service's health).
   */
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import { authStore } from "#lib/stores/auth.ts";
  import { readOnlyReason } from "#lib/auth/capabilities.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import Timestamp from "#lib/components/page/Timestamp.svelte";
  import Figure from "#lib/components/page/Figure.svelte";
  import RefreshCw from "@lucide/svelte/icons/refresh-cw";
  import { api } from "#lib/api/client.ts";
  import {
    createRunClaudeRunnerMutation, createRunCodexRunnerMutation, createRunGrokRunnerMutation, createRunKimiRunnerMutation,
    runnerKeys, type RunnerRunResult, type RunnerStateResponse,
  } from "#lib/api/runner.ts";
  import { accountsKeys, type ProviderAccount } from "#lib/api/accounts.ts";
  import { ENGINE_META, type Engine } from "#lib/constants/engines.ts";
  import { runnerEngineStatus } from "#lib/components/dashboard/runner-state.ts";
  import { formatDateTime } from "#lib/utils/format.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { displayName } from "./account-state";
  import { engineCheck, signInExpiry } from "./credential-check";

  let { engine, accounts, onSignIn }: { engine: Engine; accounts: readonly ProviderAccount[]; onSignIn?: (account: ProviderAccount) => void } = $props();

  const canRead = $derived($authStore.can("admin.read"));
  const canRun = $derived($authStore.can("auth.manage"));
  const runner = createQuery<RunnerStateResponse>(() => ({
    queryKey: runnerKeys.state(),
    queryFn: () => api.get<RunnerStateResponse>("/admin/runner"),
    enabled: canRead,
    retry: false,
  }));
  const mutations = {
    codex: createRunCodexRunnerMutation(), claude: createRunClaudeRunnerMutation(), grok: createRunGrokRunnerMutation(), kimi: createRunKimiRunnerMutation(),
  };
  const run = $derived(mutations[engine]);
  const qc = useQueryClient();
  const label = $derived(ENGINE_META[engine].label);
  const status = $derived(runner.data?.runner ?? null);
  const check = $derived(status ? engineCheck(status, engine, run.isPending) : null);
  const expiry = $derived(engine === "claude" ? signInExpiry(runnerEngineStatus(status, engine)?.login_expiry, accounts) : null);
  const disabledReason = $derived(!canRun ? readOnlyReason("auth.manage") : !check?.runnable ? "The credential check service is not ready; see the Overview." : undefined);

  function checkNow(): void {
    run.mutate(undefined, {
      onSuccess: (data: RunnerRunResult) => {
        if (data.status === "ok") toast.success(`${label} credential check ok`);
        else toast.error(data.reason || data.detail || `${label} credential check failed`);
      },
      onError: (err: Error) => toast.error(err.message || `${label} credential check could not start`),
      // A check can change the verdict the account rows show below.
      onSettled: () => { void qc.invalidateQueries({ queryKey: accountsKeys.all() }); },
    });
  }
</script>

{#if check}
  <Figure label="Credential check" value={check.word} tone={check.tone} testId="summary-credential-check" state={check.word}>
    {#snippet action()}
      <Button variant="ghost" size="icon" class="h-7 w-7 text-muted-foreground hover:text-foreground pointer-coarse:h-11 pointer-coarse:w-11" onclick={checkNow}
        disabled={!!disabledReason || run.isPending} title={disabledReason ?? `Check ${label} now`} aria-label={`Check ${label} now`} aria-disabled={!!disabledReason || run.isPending}>
        <RefreshCw class={cn("h-4 w-4", run.isPending && "animate-spin motion-reduce:animate-none")} aria-hidden="true" />
      </Button>
    {/snippet}
    {#snippet extra()}
      {#if check.at}<dd class="text-caption text-muted-foreground">checked <Timestamp value={check.at} compact /></dd>{/if}
      {#if check.error}<dd class="max-w-sm break-words text-caption text-destructive" data-testid="credential-check-error">{check.error}</dd>{/if}
    {/snippet}
  </Figure>
{/if}
{#if expiry}
  <Figure label="Sign-in expiry" value={expiry.text} tone={expiry.tone} sub={expiry.account ? displayName(expiry.account) : undefined} testId="summary-sign-in-expiry">
    {#snippet extra()}
      {#if expiry.at}<dd class="text-caption text-muted-foreground"><time datetime={expiry.at} title={formatDateTime(expiry.at)}>{formatDateTime(expiry.at)}</time></dd>{/if}
      <dd class="text-caption text-muted-foreground">
        {#if expiry.account && onSignIn && canRun}
          <Button variant="link" size="sm" class="h-auto min-h-6 p-0 text-caption pointer-coarse:min-h-11" onclick={() => onSignIn(expiry.account!)}>Sign in as {displayName(expiry.account)}…</Button>
        {:else if canRun}
          Renew it with Sign in… in the account's actions.
        {:else}
          Renewing it needs auth.manage.
        {/if}
      </dd>
    {/snippet}
  </Figure>
{/if}
