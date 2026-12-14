<script lang="ts">
  /**
   * "Sign in here": a provider login run by the server, finished in the operator's browser
   * (docs/interface-api.md, "Console provider sign-in"). Mounted only inside `SeedAuthPanel`,
   * so the panel stays the one auth UI; `hasPendingInput()` / `submit()` there remain upload-only.
   *
   * - Nothing starts on mount or tab select: the wizard mounts one panel per engine and the
   *   server allows four open sign-ins. An open attempt of this operator for the same account
   *   (or the same engine's "add") is resumed instead, so closing the dialog loses nothing.
   * - Live state comes from the WS event `accounts.login.updated`, which the server publishes on
   *   every attempt change; it carries no link or code, so it only invalidates the attempt query.
   * - Success is the server's `stored` (a verified store), never an accepted code (ACC-5).
   */
  import { untrack } from "svelte";
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import LoaderCircle from "@lucide/svelte/icons/loader-circle";
  import ExternalLink from "@lucide/svelte/icons/external-link";
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  import { Alert, AlertDescription, AlertTitle } from "#lib/components/ui/alert/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import * as Collapsible from "#lib/components/ui/collapsible/index.ts";
  import Timestamp from "#lib/components/page/Timestamp.svelte";
  import { ApiError } from "#lib/api/client.ts";
  import type { AuthEngine } from "#lib/api/auth.ts";
  import { loginKeys, loginsApi, type LoginAttempt, type LoginOverview } from "#lib/api/logins.ts";
  import { engineLabel } from "#lib/constants/engines.ts";
  import { missingCapabilityReason } from "#lib/auth/capabilities.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import {
    endedNotice, failureView, loginCapability, loginHintFor, openAttemptFor, providerName, startRefusal, unavailableNotice,
    type LoginNotice, type LoginTarget,
  } from "#lib/components/accounts/login-flow.ts";

  type Props = {
    engine: AuthEngine;
    /** Renew: the stored account. Without it, a sign-in adds an account to the engine's pool. */
    accountId?: number;
    /** Renew: the account's display name, so the dialog names it (ACC-1). */
    accountName?: string;
    /** Renew, Claude: the account's known address, offered as "Sign in as". */
    accountEmail?: string | null;
    /** Add: the name for a newly created account. */
    label?: string;
    overview: LoginOverview | undefined;
    overviewPending: boolean;
    overviewFailed: boolean;
    /** The store was verified. */
    onSignedIn: (attempt: LoginAttempt) => void;
    /** Shown as "Done" after a verified store, when the container can close. */
    onDone?: () => void;
  };
  let { engine, accountId, accountName, accountEmail, label, overview, overviewPending, overviewFailed, onSignedIn, onDone }: Props = $props();

  const idPrefix = $props.id();
  const qc = useQueryClient();
  const canLogin = $derived($authStore.can("auth.login"));
  const engineName = $derived(engineLabel(engine));
  const provider = $derived(providerName(engine, engineName));
  const target = $derived<LoginTarget>(accountId !== undefined ? { mode: "renew", accountId } : { mode: "add", engine });
  const context = $derived({ engineName, provider, accountName: accountName ?? null });

  let attemptId = $state<string | null>(null);
  let refusal = $state<LoginNotice | null>(null);
  let actionError = $state<string | null>(null);
  let busy = $state<"start" | "code" | "retry" | "cancel" | null>(null);
  let code = $state("");
  let codeError = $state<string | null>(null);
  let notified = $state(false);
  let resumeChecked = false;

  // Resume this operator's running sign-in for the same target, once, when the overview is known.
  $effect(() => {
    if (resumeChecked || !overview) return;
    resumeChecked = true;
    const open = openAttemptFor(overview, untrack(() => target));
    if (open?.mine) untrack(() => { if (attemptId === null) attemptId = open.attempt_id; });
  });

  const attemptQuery = createQuery(
    () => ({
      queryKey: loginKeys.attempt(attemptId ?? "none"),
      queryFn: () => loginsApi.get(attemptId!),
      enabled: attemptId !== null,
      retry: false,
      refetchOnWindowFocus: false,
    }),
  );
  const attempt = $derived(attemptId !== null ? (attemptQuery.data ?? null) : null);
  // Another admin's running sign-in for the same target: visible, cancellable, not continuable.
  const foreign = $derived(attemptId === null ? (openAttemptFor(overview, target) ?? null) : null);
  const foreignAttempt = $derived(foreign && !foreign.mine ? foreign : null);
  const capability = $derived(loginCapability(overview, engine));
  const unavailable = $derived(overviewPending ? null : unavailableNotice(overviewFailed ? null : capability, engineName));
  const failure = $derived(attempt?.state === "failed" ? failureView(attempt.failure, context) : null);
  const ended = $derived(attempt ? endedNotice(attempt) : null);

  // One notification per stored attempt, however often it is read back.
  $effect(() => {
    if (attempt?.state === "stored" && !notified) {
      notified = true;
      untrack(() => onSignedIn(attempt));
    }
  });

  function keep(view: LoginAttempt): void {
    qc.setQueryData(loginKeys.attempt(view.attempt_id), view);
    void qc.invalidateQueries({ queryKey: loginKeys.overview(), exact: true });
  }

  async function start(): Promise<void> {
    refusal = null;
    actionError = null;
    code = "";
    codeError = null;
    busy = "start";
    try {
      const hint = loginHintFor(engine, accountEmail);
      const view = await loginsApi.start(
        target.mode === "renew"
          ? { mode: "renew", account_id: target.accountId, ...(hint ? { login_hint: hint } : {}) }
          : { mode: "add", engine, ...(label?.trim() ? { label: label.trim() } : {}) },
      );
      notified = false;
      keep(view);
      attemptId = view.attempt_id;
    } catch (err) {
      const outcome = err instanceof ApiError ? startRefusal(err, engineName) : startRefusal({ message: err instanceof Error ? err.message : undefined }, engineName);
      if (outcome.kind === "resume") {
        notified = false;
        attemptId = outcome.attemptId;
      } else if (outcome.kind === "other_admin") {
        attemptId = null;
        void qc.invalidateQueries({ queryKey: loginKeys.overview(), exact: true });
        refusal = { tone: "warning", title: "Another admin is signing in", body: "A sign-in for this is already running for another admin. Wait for it, or cancel it here." };
      } else {
        refusal = outcome.notice;
      }
    } finally {
      busy = null;
    }
  }

  async function submitCode(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (!attemptId) return;
    codeError = null;
    const value = code.trim();
    if (!value) {
      codeError = `Paste the code the ${provider} page shows after you approve.`;
      return;
    }
    busy = "code";
    try {
      keep(await loginsApi.code(attemptId, value));
      code = "";
    } catch (err) {
      if (err instanceof ApiError && err.code === "login_not_awaiting_code") void attemptQuery.refetch();
      else codeError = err instanceof Error ? err.message : "The code could not be sent.";
    } finally {
      busy = null;
    }
  }

  async function retry(): Promise<void> {
    if (!attemptId) return;
    actionError = null;
    busy = "retry";
    try {
      keep(await loginsApi.retry(attemptId));
    } catch (err) {
      actionError = err instanceof Error ? err.message : "The credential could not be stored again.";
      void attemptQuery.refetch();
    } finally {
      busy = null;
    }
  }

  async function cancel(id: string): Promise<void> {
    actionError = null;
    busy = "cancel";
    try {
      const view = await loginsApi.cancel(id);
      if (id === attemptId) keep(view);
      else void qc.invalidateQueries({ queryKey: loginKeys.overview(), exact: true });
      if (id !== attemptId) refusal = null;
    } catch (err) {
      actionError = err instanceof Error ? err.message : "The sign-in could not be cancelled.";
    } finally {
      busy = null;
    }
  }

  // One click from a stuck or mistyped sign-in to a fresh one: the running
  // attempt is cancelled first, so the one-per-account rule never refuses it.
  async function startOver(): Promise<void> {
    if (attemptId) {
      await cancel(attemptId);
      if (actionError) return;
    }
    await start();
  }

  const alertVariant = (tone: LoginNotice["tone"]) => (tone === "destructive" ? "destructive" : tone === "warning" ? "warning" : tone === "info" ? "info" : "default");
</script>

{#snippet notice(n: LoginNotice)}
  <Alert variant={alertVariant(n.tone)}>
    <AlertTitle>{n.title}</AlertTitle>
    <AlertDescription>{n.body}</AlertDescription>
  </Alert>
{/snippet}

{#snippet transcript(lines: string[])}
  {#if lines.length}
    <Collapsible.Root>
      <Collapsible.Trigger class="group -ml-2 flex min-h-9 items-center gap-1.5 rounded-md px-2 text-body-sm font-medium text-muted-foreground hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring">
        <ChevronRight class="h-4 w-4 transition-transform group-data-[state=open]:rotate-90" aria-hidden="true" />
        Sign-in output
      </Collapsible.Trigger>
      <Collapsible.Content>
        <pre class="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md border bg-muted p-3 font-mono text-body-sm" aria-label="Sign-in output, sanitized">{lines.join("\n")}</pre>
      </Collapsible.Content>
    </Collapsible.Root>
  {/if}
{/snippet}

{#snippet startButton(text: string, variant: "default" | "outline" = "default")}
  <Button {variant} onclick={start} disabled={busy !== null}>{busy === "start" ? "Starting…" : text}</Button>
{/snippet}

<div class="space-y-4" data-testid="provider-login">
  {#if !canLogin}
    <Alert>
      <AlertTitle>Signing in from the console is not available to you</AlertTitle>
      <AlertDescription>{missingCapabilityReason("auth.login")} Upload and the one-time command are unaffected.</AlertDescription>
    </Alert>
  {:else if attempt}
    {#if attempt.state === "starting"}
      <p class="flex items-center gap-2 text-body text-muted-foreground" role="status">
        <LoaderCircle class="h-4 w-4 animate-spin" aria-hidden="true" />Starting the {engineName} sign-in…
      </p>
    {:else if attempt.state === "awaiting_user" && attempt.sign_in}
      {@const signIn = attempt.sign_in}
      <ol class="space-y-6">
        <li class="space-y-2">
          <h4 class="text-body font-semibold">1. Open the {provider} sign-in page</h4>
          {#if signIn.needs_code && signIn.login_hint}
            <p class="text-body">Sign in as <strong class="break-all">{signIn.login_hint}</strong>.</p>
          {/if}
          {#if engine === "kimi" && target.mode === "renew"}
            <p class="text-body-sm text-muted-foreground">Kimi Code cannot tell accounts apart: sign in with the account this renewal is for.</p>
          {/if}
          <div class="flex flex-wrap gap-2">
            <Button href={signIn.url} target="_blank" rel="noopener noreferrer">
              <ExternalLink class="h-4 w-4" aria-hidden="true" />Open sign-in page
            </Button>
            <CopyButton value={signIn.url} label="Copy link" copiedLabel="Link copied" toastMessage="Sign-in link copied" />
          </div>
          <p class="break-all font-mono text-body-sm text-muted-foreground">{signIn.url}</p>
        </li>
        {#if signIn.needs_code}
          <li class="space-y-2">
            <h4 class="text-body font-semibold">2. Paste the sign-in code</h4>
            <form class="space-y-3" onsubmit={submitCode}>
              <FormField
                id="{idPrefix}-login-code"
                label="Sign-in code"
                hint={`${provider} shows it after you approve. Paste it exactly, on one line.`}
                error={codeError ?? attempt.input_error?.message ?? undefined}
              >
                {#snippet children(f)}
                  <Input
                    id="{idPrefix}-login-code"
                    bind:value={code}
                    autocomplete="off"
                    autocapitalize="off"
                    spellcheck={false}
                    class="font-mono"
                    aria-describedby={f.describedBy}
                    aria-invalid={f.invalid}
                    disabled={busy === "code"}
                  />
                {/snippet}
              </FormField>
              <Button type="submit" disabled={busy !== null}>{busy === "code" ? "Completing…" : "Complete sign-in"}</Button>
            </form>
          </li>
        {:else if signIn.user_code}
          <li class="space-y-2">
            <h4 class="text-body font-semibold">2. Enter this code</h4>
            <div class="flex flex-wrap items-center gap-3">
              <p class="select-all font-mono text-h2 font-semibold tabular-nums" aria-label={`One-time code ${signIn.user_code.split("").join(" ")}`}>{signIn.user_code}</p>
              <CopyButton value={signIn.user_code} label="Copy code" copiedLabel="Code copied" toastMessage="Code copied" size="sm" />
            </div>
            {#if signIn.code_expires_at ?? attempt.deadline_at}
              <p class="text-body-sm text-muted-foreground">Code expires <Timestamp value={signIn.code_expires_at ?? attempt.deadline_at} live /></p>
            {/if}
            <p class="flex items-center gap-2 text-body text-muted-foreground" role="status">
              <LoaderCircle class="h-4 w-4 animate-spin" aria-hidden="true" />Waiting for your approval…
            </p>
          </li>
        {/if}
      </ol>
      {#if signIn.needs_code && attempt.deadline_at}
        <p class="text-body-sm text-muted-foreground">The link stops working <Timestamp value={attempt.deadline_at} live />.</p>
      {/if}
      <div class="flex flex-wrap gap-2">
        <Button variant="outline" onclick={startOver} disabled={busy !== null}>{busy === "start" ? "Starting…" : "Start over"}</Button>
        <Button variant="ghost" onclick={() => cancel(attempt.attempt_id)} disabled={busy !== null}>{busy === "cancel" ? "Cancelling…" : "Cancel sign-in"}</Button>
      </div>
    {:else if attempt.state === "awaiting_user" || attempt.state === "verifying"}
      <div class="space-y-1">
        <p class="flex items-center gap-2 text-body font-medium" role="status">
          <LoaderCircle class="h-4 w-4 animate-spin" aria-hidden="true" />Verifying with {provider}…
        </p>
        <p class="text-body-sm text-muted-foreground">The new credential is stored only after a live check with the provider confirms it.</p>
      </div>
    {:else if attempt.state === "stored"}
      <p class="text-body" role="status">Signed in and verified. The result is shown above.</p>
      {#if onDone}<Button onclick={onDone}>Done</Button>{/if}
    {:else if failure}
      {@render notice(failure)}
      {#if failure.retry && attempt.retry_until}
        <p class="text-body-sm text-muted-foreground">The signed-in credential is held until <Timestamp value={attempt.retry_until} absolute />.</p>
      {/if}
      <div class="flex flex-wrap gap-2">
        {#if failure.retry}
          <Button onclick={retry} disabled={busy !== null}>{busy === "retry" ? "Storing…" : "Store the credential again"}</Button>
          <Button variant="ghost" onclick={() => cancel(attempt.attempt_id)} disabled={busy !== null}>Discard this sign-in</Button>
          <Button variant="outline" onclick={startOver} disabled={busy !== null}>Start over</Button>
        {:else}
          {@render startButton("Start a new sign-in")}
        {/if}
      </div>
      {@render transcript(attempt.transcript)}
    {:else if ended}
      {@render notice(ended)}
      {@render startButton("Start a new sign-in")}
    {/if}
  {:else if attemptId !== null && attemptQuery.isPending}
    <p class="text-body text-muted-foreground" role="status">Loading the sign-in…</p>
  {:else if attemptId !== null && attemptQuery.isError}
    {@render notice({ tone: "destructive", title: "This sign-in cannot be shown", body: attemptQuery.error instanceof Error ? attemptQuery.error.message : "It could not be loaded." })}
    {@render startButton("Start a new sign-in")}
  {:else if foreignAttempt}
    <Alert variant="warning">
      <AlertTitle>Another admin is signing in</AlertTitle>
      <AlertDescription>
        A {target.mode === "renew" ? "renewal of this account" : `${engineName} sign-in`} is in progress for another admin, started
        <Timestamp value={foreignAttempt.created_at} />. Only they can continue it; cancelling it changes nothing that is stored.
      </AlertDescription>
    </Alert>
    <Button variant="outline" onclick={() => cancel(foreignAttempt.attempt_id)} disabled={busy !== null}>{busy === "cancel" ? "Cancelling…" : "Cancel their sign-in"}</Button>
  {:else if overviewPending}
    <p class="text-body text-muted-foreground" role="status">Checking whether {engineName} sign-in is available…</p>
  {:else if unavailable}
    {@render notice(unavailable)}
  {:else}
    <div class="space-y-1">
      <p class="text-body">
        {#if target.mode === "renew"}
          Sign in to {provider} in your browser to renew {accountName ?? "this account"}.
        {:else}
          Sign in to {provider} in your browser to add the account to the {engineName} pool.
        {/if}
      </p>
      <p class="text-body-sm text-muted-foreground">
        The server runs the {engineName} CLI sign-in and gives you its sign-in link{engine === "codex" ? " and a one-time code" : ""}. Nothing is stored until {provider} confirms the new credential.
      </p>
    </div>
    {#if refusal}{@render notice(refusal)}{/if}
    {@render startButton(`Sign in to ${provider}`)}
  {/if}
  {#if actionError}
    <Alert variant="destructive"><AlertTitle>Could not complete this step</AlertTitle><AlertDescription>{actionError}</AlertDescription></Alert>
  {/if}
</div>
