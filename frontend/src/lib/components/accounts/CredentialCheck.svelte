<script lang="ts">
  /**
   * The engine's credential check as one item of the tab's summary line (D-9, VIS-5: label and
   * value, no tile): the server's verdict on the engine's serving credential ("OK" plain, "Failed"
   * in danger with the server's reason and time, anything else muted), "Check <Engine> now" for
   * `auth.manage`, and for Claude the sign-in's expiry when it needs the operator, with the console
   * sign-in as its remedy. Read with `admin.read` (`GET /admin/runner`); without it, or while the
   * read fails, the item is left out (the Overview owns the check service's health).
   */
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import { authStore } from "#lib/stores/auth.ts";
  import { readOnlyReason } from "#lib/auth/capabilities.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import Timestamp from "#lib/components/page/Timestamp.svelte";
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
  const tones = { default: "text-foreground", muted: "text-muted-foreground", danger: "text-destructive" } as const;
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
  <div class="flex flex-wrap items-baseline gap-x-1.5" data-testid="summary-credential-check" data-state={check.word}>
    <dt class="text-muted-foreground">Credential check</dt>
    <dd class={cn("font-medium", tones[check.tone])}>{check.word}</dd>
    {#if check.at}<dd class="text-muted-foreground">(checked <Timestamp value={check.at} compact />)</dd>{/if}
    <dd>
      <Button variant="link" size="sm" class="h-auto min-h-6 p-0 pointer-coarse:min-h-11" onclick={checkNow}
        disabled={!!disabledReason || run.isPending} title={disabledReason} aria-disabled={!!disabledReason || run.isPending}>
        Check {label} now
      </Button>
    </dd>
    {#if check.error}<dd class="w-full break-words text-destructive" data-testid="credential-check-error">{check.error}</dd>{/if}
  </div>
{/if}
{#if expiry}
  <div class="flex flex-wrap items-baseline gap-x-1.5" data-testid="summary-sign-in-expiry">
    <dt class="text-muted-foreground">Sign-in expiry</dt>
    <dd class={cn("font-medium", expiry.tone === "danger" ? "text-destructive" : "text-warning")}>
      {expiry.text}{#if expiry.account}{" "}<span class="font-normal">({displayName(expiry.account)})</span>{/if}
    </dd>
    {#if expiry.at}<dd class="text-muted-foreground"><time datetime={expiry.at} title={formatDateTime(expiry.at)}>{formatDateTime(expiry.at)}</time></dd>{/if}
    <dd class="text-muted-foreground">
      {#if expiry.account && onSignIn && canRun}
        <Button variant="link" size="sm" class="h-auto min-h-6 p-0 pointer-coarse:min-h-11" onclick={() => onSignIn(expiry.account!)}>Sign in as {displayName(expiry.account)}…</Button>
      {:else if canRun}
        Renew it with Sign in… in the account's actions.
      {:else}
        Renewing it needs auth.manage.
      {/if}
    </dd>
  </div>
{/if}
