<script lang="ts">
  /**
   * The account list's heading, with what its rows cannot say: the pool's average and which account the
   * next session gets. At the right, when the engine's sign-in was last checked and the button that
   * checks it now. A failed check or a sign-in about to end stands here only when no row can say it.
   */
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import RefreshCw from "@lucide/svelte/icons/refresh-cw";
  import { authStore } from "#lib/stores/auth.ts";
  import { readOnlyReason } from "#lib/auth/capabilities.ts";
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import { IconAction, Timestamp } from "#lib/components/page/index.ts";
  import { InfoTip } from "#lib/components/ui/tooltip/index.ts";
  import { DangerIcon, WarningIcon } from "#lib/verdict/tone-icons.ts";
  import {
    createRunClaudeRunnerMutation, createRunCodexRunnerMutation, createRunGrokRunnerMutation, createRunKimiRunnerMutation,
    type RunnerRunResult, type RunnerStatus,
  } from "#lib/api/runner.ts";
  import { accountsApi, accountsKeys } from "#lib/api/accounts.ts";
  import { ENGINE_META, type Engine } from "#lib/constants/engines.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { nextSessionRule } from "./account-policy";
  import { displayName, loginHealthOf, needsAttention, poolDetailText, poolScore, scoreText, type EnginePool } from "./account-state";
  import { blamedAccount, engineCheck, type SignInExpiry } from "./credential-check";

  type Props = {
    engine: Engine;
    pool: EnginePool;
    /** The credential check service's report; null without `admin.read` or before it answered. */
    status: RunnerStatus | null;
    /** The engine's sign-in that is about to end. */
    expiry?: SignInExpiry | null;
    /** No tab names the engine: its logo stands before the heading. */
    logo?: boolean;
  };
  let { engine, pool, status, expiry = null, logo = false }: Props = $props();

  const label = $derived(ENGINE_META[engine].label);
  const canRun = $derived($authStore.can("auth.manage"));

  // The same reading as "How work is shared" below; the rule in words, never an account worked out here.
  const policy = createQuery(() => ({ queryKey: accountsKeys.policy(engine), queryFn: () => accountsApi.policy(engine) }));
  const drained = $derived(pool.draining.find((account) => account.drain?.phase === "open") ?? null);
  const rule = $derived(pool.usable.length > 1 ? nextSessionRule(policy.data, drained ? displayName(drained) : null) : null);
  const average = $derived(pool.usable.length > 1 ? (pool.avgWeekly !== null ? `Weekly average ${pool.avgWeekly}%` : pool.avgShort !== null ? `5-hour average ${pool.avgShort}%` : "") : "");
  // How the average is counted: the least used account by name, then who is counted and who is not.
  const counted = $derived.by(() => {
    const read = pool.usable.filter((account) => loginHealthOf(account) === "ok" && poolScore(account) !== null).length;
    const least = pool.best && (read > 1 || !pool.unread.length) ? `Least used: ${displayName(pool.best)} ${scoreText(pool.best)}.` : "";
    return [least, poolDetailText(pool)].filter(Boolean).join(" ");
  });
  const full = $derived(pool.accounts.length > 0 && !pool.headroom.length && pool.reporting > 0);

  const mutations = {
    codex: createRunCodexRunnerMutation(), claude: createRunClaudeRunnerMutation(), grok: createRunGrokRunnerMutation(), kimi: createRunKimiRunnerMutation(),
  };
  const run = $derived(mutations[engine]);
  const qc = useQueryClient();
  const check = $derived(status ? engineCheck(status, engine, run.isPending) : null);
  const failed = $derived(check?.tone === "danger");
  // The account a failed check blames says so in its own row, with the button that repairs it.
  const blamed = $derived(failed ? blamedAccount(check?.error ?? null, pool.accounts) : null);
  const unsaid = $derived(failed && !(blamed && needsAttention(blamed)));
  const blocked = $derived(!canRun ? readOnlyReason("auth.manage") : !check?.runnable ? "The credential check service is not ready; see the Overview." : "");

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

<div class="space-y-1.5">
  <div class="flex flex-wrap items-center justify-between gap-x-6 gap-y-0.5">
    <h2 class="flex items-center gap-2 text-h2">{#if logo}<EngineMark {engine} />{/if}{label} accounts</h2>
    {#if check}
      <div class="-mr-2 flex min-h-8 items-center gap-0.5 text-body-sm text-muted-foreground" data-testid="summary-credential-check" data-state={check.word}>
        {#if check.at && (check.word === "OK" || (failed && !unsaid))}<span>Checked <Timestamp value={check.at} compact live /></span>
        {:else if !failed}<span>{check.word === "Checking" ? "Checking…" : check.word}</span>{/if}
        <span title={blocked || undefined}>
          <IconAction size="sm" label={`Check ${label} now`} disabled={!!blocked || run.isPending} onclick={checkNow}>
            <RefreshCw class={cn(run.isPending && "animate-spin motion-reduce:animate-none")} aria-hidden="true" />
          </IconAction>
        </span>
      </div>
    {/if}
  </div>
  {#if full || average || rule}
    <p class="-mt-1 text-body-sm text-muted-foreground" data-testid="account-summary">
      {#if full}<span class="inline-flex items-center gap-1 font-medium text-warning" data-testid="summary-room"><WarningIcon class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />No account has room</span>{#if average || rule}{" · "}{/if}{/if}
      {#if rule}<a class="rounded-sm underline decoration-border underline-offset-[0.2em] outline-hidden transition-colors hover:text-foreground hover:decoration-current focus-visible:ring-2 focus-visible:ring-ring" href="#account-policy" data-testid="summary-next">{full ? "new" : "New"} sessions {rule}</a>{/if}
      <!-- On a phone the average waits in Quota pace below, so the first account stands higher. -->
      {#if average}<span class={cn(rule && "max-sm:hidden")}>{#if rule}{" · "}{/if}<InfoTip class="min-h-0 tabular-nums underline decoration-muted-foreground/50 decoration-dotted underline-offset-[0.2em] hover:text-foreground"><span data-testid="summary-usage">{rule || full ? average.charAt(0).toLowerCase() + average.slice(1) : average}</span>{#snippet content()}<p class="text-body-sm">{counted}</p>{/snippet}</InfoTip></span>{/if}
    </p>
  {/if}
  {#if check && unsaid}
    <p class="flex items-start gap-2 text-body-sm" data-testid="credential-check-error">
      <DangerIcon class="mt-0.5 h-3.5 w-3.5 shrink-0 text-destructive" aria-hidden="true" />
      <span class="min-w-0 [overflow-wrap:anywhere]"><span class="font-medium text-destructive">Check failed{#if check.at}{" "}<Timestamp value={check.at} compact />{/if}</span>{#if check.error}{" · "}{check.error}{/if}</span>
    </p>
  {/if}
  {#if expiry && !expiry.account}
    {@const Glyph = expiry.tone === "danger" ? DangerIcon : WarningIcon}
    {@const ink = expiry.tone === "danger" ? "text-destructive" : "text-warning"}
    <p class="flex items-start gap-2 text-body-sm" data-testid="summary-sign-in-expiry">
      <Glyph class={cn("mt-0.5 h-3.5 w-3.5 shrink-0", ink)} aria-hidden="true" />
      <span class="min-w-0"><span class={cn("font-medium", ink)}>A {label} {expiry.text.replace(/^S/, "s")}</span>{#if expiry.at}{" · "}<Timestamp value={expiry.at} absolute />{/if}<span class="text-muted-foreground">{" · "}{canRun ? "renew it from its account's menu" : "renewing it needs auth.manage"}</span></span>
    </p>
  {/if}
</div>
