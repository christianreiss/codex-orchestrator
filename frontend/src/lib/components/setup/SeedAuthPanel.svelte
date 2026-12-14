<script lang="ts" module>
  /** What `submit()` did. `empty` means there was nothing to upload. */
  export type SeedOutcome = "verified" | "pending" | "failed" | "error" | "empty";

</script>

<script lang="ts">
  import { formatDateTime } from "#lib/utils/format.ts";
  import { ENGINE_META, engineLabel } from "#lib/constants/engines.ts";
  /**
   * Canonical provider-auth seeding, without any container chrome.
   *
   * Extracted from SeedAuthDialog so the wizard and the hosts-page dialog share
   * one implementation — this is the only canonical-auth UI in the product, and
   * two copies would drift immediately.
   *
   * Methods: **Sign in here** (`ProviderLoginFlow`, a server-run provider login, mounted
   * only here), **Upload**, **One-time command** and, when adding an account on the Accounts
   * page, the wrapper's own **`<persona> accounts add`** (an isolated login on a host that
   * already runs the wrapper). `hasPendingInput()` and `submit()` concern Upload alone; a sign-in has its own explicit start and its own completion (`onStored` on Done).
   *
   * Two things it gets right that the original did not:
   *
   *  - **HTTP 200 is not success.** `storeCandidate` answers 200 with
   *    `verification_state: 'pending' | 'failed'`, and the setup checklist
   *    counts only `verified`. A blanket success toast left operators staring at
   *    a red checklist with no explanation, so the outcome is reported as it
   *    actually came back.
   *  - **A dead auth runner is diagnosed, not retried.** Every store is gated
   *    behind a live runner probe; without one, each attempt returns 503. Saying
   *    so up front beats three identical failures.
   */
  import { untrack } from "svelte";
  import * as Tabs from "#lib/components/ui/tabs/index.ts";
  import { RadioGroup, RadioGroupItem } from "#lib/components/ui/radio-group/index.ts";
  import { ChoiceCard } from "#lib/components/ui/choice-card/index.ts";
  import { ReadonlyCodeBlock } from "#lib/components/ui/code-block/index.ts";
  import { Alert, AlertDescription, AlertTitle } from "#lib/components/ui/alert/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Label } from "#lib/components/ui/label/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import {
    createSeedCommandMutation,
    createUploadAuthMutation,
    type AuthEngine,
  } from "#lib/api/auth.ts";
  import { invalidateSetup } from "#lib/api/setup.ts";
  import { autoCopyText } from "#lib/utils/clipboard.ts";
  import { useFleetEngines, fleetDisabledTitle } from "#lib/engines/fleet-engines.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { loginKeys, loginsApi, type LoginAttempt, type LoginOverview } from "#lib/api/logins.ts";
  import { loginCapability, signInSupported } from "#lib/components/accounts/login-flow.ts";
  import ProviderLoginFlow from "./ProviderLoginFlow.svelte";

  type Props = {
    accountId?: number;
    accountLabel?: string;
    accountManagement?: boolean;
    /** Engines offered. One entry hides the engine picker entirely. */
    allowedEngines?: AuthEngine[];
    defaultEngine?: AuthEngine;
    /** Set false when the auth runner's last health probe failed for this engine. */
    runnerHealthy?: boolean;
    /** Rendered under the tabs; the dialog passes its footer buttons here. */
    footer?: import("svelte").Snippet<[{ busy: boolean; submit: () => Promise<void> }]>;
    /**
     * Hide the in-panel Upload button. The wizard sets it: its footer is the
     * only commit action and calls the exported `submit()` instead.
     */
    hideActions?: boolean;
    onStored?: (outcome: "verified" | "pending" | "failed") => void;
    /** Select "Sign in here" first (renewing a login). */
    preferSignIn?: boolean;
    /** Renew: the account's display name and known address, for the sign-in tab. */
    accountName?: string;
    accountEmail?: string | null;
  };

  let {
    accountId, accountLabel, accountManagement = false,
    allowedEngines = ["codex", "claude", "grok", "kimi"],
    defaultEngine = "codex",
    runnerHealthy = true,
    footer,
    hideActions = false,
    onStored,
    preferSignIn = false,
    accountName,
    accountEmail,
  }: Props = $props();

  const idPrefix = $props.id();
  const qc = useQueryClient();
  const seedCmd = createSeedCommandMutation();
  const uploadAuth = createUploadAuthMutation(qc);

  type UploadMode = "apikey" | "chatgpt";
  type Method = "signin" | "upload" | "command" | "wrapper";

  // Console sign-in (ProviderLoginFlow). Its tab leads and is selected when the engine has a
  // console sign-in, judged from the overview the container already holds when the panel mounts:
  // an overview that lands later never reorders or reselects the tabs under the operator.
  const canReadLogins = $derived($authStore.can("auth.read_metadata"));
  const canLogin = $derived($authStore.can("auth.login"));
  const loginOverview = createQuery(() => ({ queryKey: loginKeys.overview(), queryFn: loginsApi.overview, enabled: canReadLogins, retry: false }));
  const overviewAtMount = untrack(() => qc.getQueryData<LoginOverview>(loginKeys.overview()));
  const defaultMethod = (option: AuthEngine): Method =>
    preferSignIn || (canLogin && loginCapability(overviewAtMount, option)?.available === true) ? "signin" : "upload";
  let methodChosen = false;
  let activeTab = $state<Method>(untrack(() => defaultMethod(allowedEngines.includes(defaultEngine) ? defaultEngine : allowedEngines[0]!)));
  // Seed once and let the operator drive it from there; `reset()` re-applies
  // the prop when the container wants a fresh panel. `untrack` says that is
  // deliberate rather than a missed reactive read.
  let engine: AuthEngine = $state(
    untrack(() => (allowedEngines.includes(defaultEngine) ? defaultEngine : allowedEngines[0]!)),
  );
  // Codex only: an API key is a real value an operator can type; a ChatGPT
  // session is a pair of opaque JWTs that only ever come from
  // ~/.codex/auth.json, so that path keeps the paste/upload textarea.
  // The fleet is built around subscriptions, so the session is the default.
  let uploadMode = $state<UploadMode>("chatgpt");
  let apiKey = $state("");
  let payload = $state("");
  let fileBusy = $state(false);
  let command = $state<string | null>(null);
  let commandExpiresAt = $state<string | null>(null);
  let result = $state<{ engine: AuthEngine; state: string; signIn?: { mode: "renew" | "add"; label: string | null; created: boolean } } | null>(null);
  let taskError = $state<string | null>(null);
  // A generated command belongs to its selected engine, not the next selection.
  $effect(() => { engine; command = null; commandExpiresAt = null; taskError = null; });
  // Until the operator picks a method, it follows the selected engine.
  $effect(() => {
    const option = engine;
    untrack(() => { if (!methodChosen) activeTab = defaultMethod(option); });
  });
  const signInFirst = $derived(preferSignIn || signInSupported(overviewAtMount, engine));
  // Adding a pool account: the wrapper's `accounts add` enrolls it from a host. Renew and replace
  // target one account, the wizard and the hosts dialog seed the first login: none of them offer it.
  const offerWrapperAdd = $derived(accountManagement && accountId === undefined);
  const wrapperCommand = $derived(`${ENGINE_META[engine].command} accounts add`);
  $effect(() => { if (!offerWrapperAdd && activeTab === "wrapper") activeTab = defaultMethod(engine); });

  const isApiKeyMode = $derived(engine === "codex" && uploadMode === "apikey");
  const busy = $derived(uploadAuth.isPending);

  // A fleet-disabled engine is not part of the fleet: the picker leaves it out
  // and the selection moves off it — including when the fleet state lands
  // after the panel mounted. The server refuses seeding it anyway (409).
  const fleet = useFleetEngines();
  const usableEngines = $derived(allowedEngines.filter((option) => $fleet.isEnabled(option)));
  const engineOff = $derived(!$fleet.isEnabled(engine));
  $effect(() => {
    if (engineOff && usableEngines.length > 0) engine = usableEngines[0]!;
  });

  // No `reset()`: containers that need a clean panel remount it instead
  // (`{#key open}` in SeedAuthDialog). An imperative reset would have to be
  // called at exactly the right moment relative to `bind:this`, and getting
  // that wrong leaves a previous operator's pasted credentials in the textarea.

  async function handleFile(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    fileBusy = true;
    try {
      const reader = new FileReader();
      const text = await new Promise<string>((resolve, reject) => {
        reader.onload = () => resolve(String(reader.result ?? ""));
        reader.onerror = () => reject(new Error("Failed to read file"));
        reader.readAsText(file);
      });
      payload = text;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to read file";
      taskError = msg;
      toast.error(msg);
    } finally {
      fileBusy = false;
      // allow same file to be selected again
      input.value = "";
    }
  }

  /** Whether the upload tab holds something `submit()` would send. */
  export function hasPendingInput(): boolean {
    return activeTab === "upload" && (isApiKeyMode ? apiKey.trim() !== "" : payload.trim() !== "");
  }

  export function isBusy(): boolean {
    return busy;
  }

  /** Uploads whatever is pasted. Reports the outcome rather than throwing. */
  export async function submit(): Promise<SeedOutcome> {
    taskError = null;
    if (engineOff) {
      toast.error(fleetDisabledTitle(engineLabel(engine)));
      return "error";
    }
    let trimmed: string;
    if (isApiKeyMode) {
      const key = apiKey.trim();
      if (!key) {
        toast.error("Paste the OpenAI API key first.");
        return "empty";
      }
      // The server rejects a bare string for codex but wraps one for claude, so
      // codex gets its envelope here.
      trimmed = JSON.stringify({ OPENAI_API_KEY: key });
    } else {
      trimmed = payload.trim();
      if (!trimmed) {
        toast.error("Paste auth payload or pick a file first.");
        return "empty";
      }
    }
    try {
      const res = await uploadAuth.mutateAsync({ engine, payload: trimmed, accountId, accountLabel, accountManagement });
      const state = res.verification_state ?? "unknown";
      result = { engine, state };
      invalidateSetup(qc);

      const name = engineLabel(engine);
      if (state === "verified") {
        toast.success(`${name} credentials verified`);
        onStored?.("verified");
        return "verified";
      } else if (state === "failed") {
        toast.error(`${name} credentials stored but failed verification`);
        onStored?.("failed");
        return "failed";
      } else {
        toast.warning(`${name} credentials stored, verification pending`);
        onStored?.("pending");
        return "pending";
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Upload failed";
      taskError = msg;
      toast.error(msg);
      return "error";
    }
  }

  async function submitUpload(): Promise<void> {
    await submit();
  }

  /** A console sign-in ended in a verified store: the same result alert as an upload. */
  function signedIn(attempt: LoginAttempt): void {
    const stored = attempt.result;
    result = { engine, state: "verified", signIn: { mode: attempt.mode, label: stored?.account_label ?? attempt.account_label ?? accountName ?? null, created: stored?.account_created === true } };
    invalidateSetup(qc);
    void qc.invalidateQueries({ queryKey: ["accounts"] });
    toast.success(`${engineLabel(engine)} credentials verified`);
  }

  async function generateCommand(): Promise<void> {
    taskError = null;
    if (engineOff) {
      toast.error(fleetDisabledTitle(engineLabel(engine)));
      return;
    }
    try {
      const res = await seedCmd.mutateAsync({ engine, accountId });
      command = res.command ?? null;
      commandExpiresAt = res.expires_at ?? null;
      if (!command) {
        // A backend without a database cannot mint a token and only
        // acknowledges the request — say so rather than showing nothing.
        toast.success("Seed request queued");
      } else {
        await autoCopyText(command, "Seed command copied", "Seed command ready");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to mint command";
      taskError = msg;
      toast.error(msg);
    }
  }

  const authTitles: Record<AuthEngine, string> = {
    codex: "ChatGPT session auth JSON", claude: "Canonical Claude auth JSON or API key",
    grok: "Grok subscription sign-in JSON", kimi: "Kimi Code subscription sign-in JSON",
  };
  const authExamples: Record<AuthEngine, string> = {
    codex: '{ "tokens": { "access_token": "…", "refresh_token": "…" }, … }',
    claude: '{ "claudeAiOauth": { "accessToken": "sk-ant-oat…" } }',
    grok: '{ "https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828": { "auth_mode": "oidc", "key": "<access-token>", "refresh_token": "<refresh-token>", "oidc_issuer": "https://auth.x.ai", "oidc_client_id": "b1a00492-073a-47ea-816f-4c329264a828", "expires_at": "2026-10-01T11:00:00Z", "create_time": "2026-10-01T10:00:00Z", "user_id": "<user-id>" } }',
    kimi: '{ "kimi_code": { "access_token": "…", "refresh_token": "…", "expires_at": 1794470400, "expires_in": 900, "scope": "kimi-code", "token_type": "Bearer" }, "device_id": "0123456789abcdef0123456789abcdef", "oauth_host": "https://auth.kimi.com", "base_url": "https://api.kimi.com/coding/v1", "last_refresh": "2026-11-12T09:00:00Z" }',
  };
</script>

{#snippet enginePicker(idPrefix: string)}
  {#if usableEngines.length > 1}
    <div class="space-y-2">
      <Label id="{idPrefix}-engine-label">Engine</Label>
      <div role="radiogroup" aria-labelledby="{idPrefix}-engine-label" class="grid grid-cols-1 gap-2 sm:grid-cols-3">
        {#each usableEngines as option (option)}
          <ChoiceCard
            id="{idPrefix}-{option}"
            size="sm"
            title={engineLabel(option)}
            checked={engine === option}
            disabled={busy || seedCmd.isPending}
            class="rounded-md"
            onSelect={() => (engine = option)}
          />
        {/each}
      </div>
    </div>
  {/if}
{/snippet}

{#if engineOff}
  <Alert variant="warning" class="mb-4">
    <AlertTitle>{engineLabel(engine)} is disabled fleet-wide</AlertTitle>
    <AlertDescription>
      Seeding, verification and one-time commands are refused while it is off. Turn it back on
      under Engines first; stored credentials are kept in the meantime.
    </AlertDescription>
  </Alert>
{/if}

<!-- The runner's own health for this engine, never a stored credential's verdict (SETUP-01). -->
{#if !runnerHealthy}
  <Alert variant="destructive" class="mb-4">
    <AlertTitle>The auth runner cannot check {engineLabel(engine)} credentials</AlertTitle>
    <AlertDescription>
      Every credential is checked with the provider through the auth runner before it is stored,
      so a new one cannot be stored until the runner is healthy. Check
      <code class="text-body-sm">docker compose logs auth-runner</code>, then choose Check again on
      the Infrastructure step.
    </AlertDescription>
  </Alert>
{/if}

{#if result}
  <Alert
    variant={result.state === "failed"
      ? "destructive"
      : result.state === "verified"
        ? "default"
        : "warning"}
    class="mb-4"
  >
    <AlertTitle>
      {engineLabel(result.engine)} credentials
      {result.state === "verified"
        ? "verified"
        : result.state === "failed"
          ? "failed verification"
          : "pending verification"}
    </AlertTitle>
    <AlertDescription>
      {#if result.state === "verified"}
        {#if result.signIn}
          {#if result.signIn.mode === "renew"}Signed in again{result.signIn.label ? ` as ${result.signIn.label}` : ""}.
          {:else if result.signIn.created}Signed in and added{result.signIn.label ? ` ${result.signIn.label}` : " the account"}.
          {:else}This sign-in belongs to {result.signIn.label ?? "an account"} already in the pool, so that existing account was refreshed instead of adding a new one.
          {/if}
        {/if}
        Stored and confirmed against the live provider. This engine is ready.
        Managed sessions running cxx 0.8.1 or newer check for updated credentials
        during the session; the native client can reload them on token refresh or auth recovery.
      {:else if result.state === "failed"}
        The runner rejected these credentials. They are stored but will not be served —
        check the value and upload again.
      {:else}
        Stored, but the runner has not confirmed them yet. The setup checklist counts only
        verified credentials, so this step stays open until it does.
      {/if}
    </AlertDescription>
  </Alert>
{/if}

<div class="space-y-6">
  {@render enginePicker(`${idPrefix}-seed-provider`)}
  <div class="space-y-1">
    <h3 class="text-base font-semibold">Connect {engineLabel(engine)}</h3>
    <p class="text-body-sm text-muted-foreground">Choose how to provide credentials. Verification confirms when the account is ready.</p>
  </div>

{#if taskError}
  <Alert variant="destructive"><AlertTitle>Could not complete this step</AlertTitle><AlertDescription>{taskError}</AlertDescription></Alert>
{/if}

<Tabs.Root value={activeTab} onValueChange={(v) => { methodChosen = true; activeTab = v as Method; }}>
  <Tabs.List class={offerWrapperAdd ? "grid w-full grid-cols-2 sm:grid-cols-4" : "grid w-full grid-cols-3"}>
    {#if signInFirst}<Tabs.Trigger value="signin" class="h-auto min-h-9 whitespace-normal text-center">Sign in here</Tabs.Trigger>{/if}
    <Tabs.Trigger value="upload" class="h-auto min-h-9 whitespace-normal text-center">Upload</Tabs.Trigger>
    <Tabs.Trigger value="command" class="h-auto min-h-9 whitespace-normal text-center">One-time command</Tabs.Trigger>
    {#if !signInFirst}<Tabs.Trigger value="signin" class="h-auto min-h-9 whitespace-normal text-center">Sign in here</Tabs.Trigger>{/if}
    {#if offerWrapperAdd}<Tabs.Trigger value="wrapper" class="h-auto min-h-9 whitespace-normal text-center"><span class="font-mono">{ENGINE_META[engine].command}</span>&nbsp;command</Tabs.Trigger>{/if}
  </Tabs.List>

  <Tabs.Content value="signin" class="space-y-4 pt-3">
    {#key engine}
      <ProviderLoginFlow
        {engine}
        {accountId}
        {accountName}
        {accountEmail}
        label={accountId === undefined ? accountLabel : undefined}
        overview={loginOverview.data}
        overviewPending={canReadLogins && loginOverview.isPending}
        overviewFailed={!canReadLogins || loginOverview.isError}
        onSignedIn={signedIn}
        onDone={onStored ? () => onStored?.("verified") : undefined}
      />
    {/key}
  </Tabs.Content>

  <Tabs.Content value="upload" class="space-y-4 pt-3">
    {#if engine === "codex"}
      <div class="space-y-2">
        <Label>Credential type</Label>
        <RadioGroup
          value={uploadMode}
          onValueChange={(v) => (uploadMode = v as UploadMode)}
          class="flex flex-wrap gap-x-4 gap-y-2"
        >
          <label class="flex items-center gap-2 text-body">
            <RadioGroupItem value="chatgpt" id="{idPrefix}-seed-upload-mode-chatgpt" />
            ChatGPT session
          </label>
          <label class="flex items-center gap-2 text-body">
            <RadioGroupItem value="apikey" id="{idPrefix}-seed-upload-mode-apikey" />
            API key
          </label>
        </RadioGroup>
      </div>
    {/if}

    {#if isApiKeyMode}
      <div class="space-y-1.5">
        <Label for="{idPrefix}-seed-upload-apikey">OpenAI API key</Label>
        <Input
          id="{idPrefix}-seed-upload-apikey"
          type="password"
          bind:value={apiKey}
          autocomplete="new-password"
          placeholder="sk-…"
        />
        <p class="text-body-sm text-muted-foreground">
          Stored as the fleet's Codex credential, the same key you'd put in
          <code class="font-mono">OPENAI_API_KEY</code>.
        </p>
      </div>
    {:else}
      <div class="space-y-1.5">
        <Label for="{idPrefix}-seed-upload-payload">
          {authTitles[engine]}
        </Label>
        <Textarea
          id="{idPrefix}-seed-upload-payload"
          class="h-40 font-mono text-body-sm"
          placeholder={authExamples[engine]}
          bind:value={payload}
        />
        {#if engine === "codex"}
          <p class="text-body-sm text-muted-foreground">
            Paste the contents of <code class="font-mono">~/.codex/auth.json</code> from a
            ChatGPT-authenticated session. These tokens are machine-generated, never hand-typed.
          </p>
        {:else if engine === "grok"}
          <p class="text-body-sm text-muted-foreground">
            Prefer <code class="font-mono">cgx login</code> or the one-time command: both run a dedicated sign-in whose refresh the orchestrator owns. xAI rotates the refresh token on every refresh, so pasting a <code class="font-mono">~/.grok/auth.json</code> that a native <code class="font-mono">grok</code> or any other tool still uses breaks whichever copy refreshes second. Paste only a sign-in used nowhere else. Subscription sign-in credentials include refresh material; an xAI API key or access token alone is not accepted.
          </p>
        {:else if engine === "kimi"}
          <p class="text-body-sm text-muted-foreground">Prefer <code>ckx login</code> or the one-time command. They run a dedicated device sign-in in a throwaway <code>KIMI_CODE_HOME</code>, upload <code>credentials/kimi-code.json</code> with its <code>device_id</code>, then delete that home. The server is the only refresher. Do not upload credentials still used by another CLI.</p>
        {:else if engine === "claude"}
          <p class="text-body-sm text-muted-foreground">
            Paste the native Claude credentials JSON. A genuine Anthropic API key is also accepted.
          </p>
        {/if}
      </div>

      <div class="space-y-1.5">
        <Label for="{idPrefix}-seed-upload-file">Or choose a credentials file</Label>
        <input
          id="{idPrefix}-seed-upload-file"
          type="file"
          accept=".json,.txt,text/plain,application/json"
          class="block min-h-9 w-full min-w-0 rounded border border-input bg-card p-2 text-body-sm file:mr-3 file:rounded file:border-0 file:bg-muted file:px-3 file:py-1 file:text-foreground"
          aria-describedby="{idPrefix}-seed-upload-file-hint"
          disabled={fileBusy || busy}
          onchange={handleFile}
        />
        <p id="{idPrefix}-seed-upload-file-hint" class="text-body-sm text-muted-foreground">
          {fileBusy ? "Reading file…" : "Reads the file into the textarea — does not auto-submit."}
        </p>
      </div>
    {/if}

    {#if footer}
      {@render footer({ busy, submit: submitUpload })}
    {:else if !hideActions}
      <Button
        onclick={submitUpload}
        disabled={busy || engineOff || (isApiKeyMode ? !apiKey.trim() : !payload.trim())}
      >
        {busy ? "Uploading…" : "Upload credentials"}
      </Button>
    {/if}
  </Tabs.Content>

  <Tabs.Content value="command" class="space-y-4 pt-3">
    {#if command}
      <ReadonlyCodeBlock
        id="{idPrefix}-seed-cmd-output"
        label="One-time command"
        value={command}
        wrap
        rows={4}
        expiresAt={commandExpiresAt ? formatDateTime(commandExpiresAt) : undefined}
      />
    {:else}
      <p class="text-body-sm text-muted-foreground">
        Generate a short-lived command, then run it once in your host's terminal
        to connect {engineLabel(engine)}. Return here after completing the sign-in.
      </p>
    {/if}
    {#if engine === "kimi"}
      <p class="text-body-sm text-muted-foreground">For Kimi Code the command runs a dedicated device sign-in in a throwaway <code>KIMI_CODE_HOME</code>, uploads the credentials and device ID, then removes that home. The server owns renewal.</p>
    {/if}
    {#if engine === "grok"}
      <p class="text-body-sm text-muted-foreground">
        For Grok it runs a dedicated <code class="font-mono">grok login --device-auth</code> in a throwaway
        home and uploads that sign-in, never the existing <code class="font-mono">~/.grok/auth.json</code>.
        Set <code class="font-mono">GROK_SEED_AUTH_PATH=/path/auth.json</code> to upload an existing sign-in
        instead, only if nothing else will use it afterwards.
      </p>
    {/if}

    <div class="flex items-center gap-2">
      <Button variant={command ? "outline" : "default"} onclick={generateCommand} disabled={seedCmd.isPending || engineOff}>
        {seedCmd.isPending ? "Generating…" : command ? "Regenerate" : "Generate"}
      </Button>
    </div>
  </Tabs.Content>

  {#if offerWrapperAdd}
    <Tabs.Content value="wrapper" class="space-y-4 pt-3">
      <ReadonlyCodeBlock id="{idPrefix}-wrapper-add-cmd" label="Run on a host" value={wrapperCommand} rows={1} />
      <p class="text-body-sm text-muted-foreground">
        Run it on a <strong>secure</strong> host where <code class="font-mono">{ENGINE_META[engine].command}</code> is
        already installed. It starts the provider sign-in in an isolated private directory, enrolls the new
        subscription as its own account and removes that directory again. The host's own sign-in and its running
        sessions stay untouched. If the sign-in belongs to an account already in the pool, that account is
        refreshed instead. Insecure hosts are refused.
      </p>
      {#if engine === "codex"}
        <p class="text-body-sm text-muted-foreground">Signs in a ChatGPT subscription; API keys are not pool accounts.</p>
      {:else if engine === "grok" || engine === "kimi"}
        <p class="text-body-sm text-muted-foreground">It runs a dedicated device sign-in whose refresh the orchestrator owns.</p>
      {/if}
      <p class="text-body-sm text-muted-foreground">
        The account name above is not sent with it: the new account appears on this page once the command
        finishes, and you can rename it there. Check it on the host with
        <code class="font-mono">{ENGINE_META[engine].command} accounts list</code>.
      </p>
    </Tabs.Content>
  {/if}
</Tabs.Root>
</div>
