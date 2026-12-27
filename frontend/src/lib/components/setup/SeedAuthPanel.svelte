<script lang="ts" module>
  /** What `submit()` did. `empty` means there was nothing to upload. */
  export type SeedOutcome = "verified" | "pending" | "failed" | "error" | "empty";

</script>

<script lang="ts">
  /**
   * How an engine gets its credential: the one auth UI of the product, shared by the setup wizard, the
   * Accounts page and the hosts' sign-in dialog. Methods: **Sign in here** (`ProviderLoginFlow`, a login the
   * server runs), **Upload**, **One-time command** and, when adding an account, the wrapper's own
   * **`<persona> accounts add`** on a host. `hasPendingInput()` and `submit()` concern Upload alone.
   *
   * HTTP 200 is not success: a store answers with `verification_state`, and only `verified` counts, so the
   * outcome is shown as it came back.
   */
  import { untrack } from "svelte";
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { RadioGroup as RadioGroupPrimitive } from "bits-ui";
  import { toast } from "svelte-sonner";
  import Check from "@lucide/svelte/icons/check";
  import { createSeedCommandMutation, createUploadAuthMutation, type AuthEngine } from "#lib/api/auth.ts";
  import { loginKeys, loginsApi, type LoginAttempt, type LoginOverview } from "#lib/api/logins.ts";
  import { invalidateSetup } from "#lib/api/setup.ts";
  import { loginCapability, signInSupported } from "#lib/components/accounts/login-flow.ts";
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import { MoreOptions } from "#lib/components/page/index.ts";
  import { Alert, AlertDescription, AlertTitle } from "#lib/components/ui/alert/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { ReadonlyCodeBlock } from "#lib/components/ui/code-block/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Label } from "#lib/components/ui/label/index.ts";
  import { RadioGroup, RadioGroupItem } from "#lib/components/ui/radio-group/index.ts";
  import * as Tabs from "#lib/components/ui/tabs/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { ENGINE_META, engineLabel } from "#lib/constants/engines.ts";
  import { useFleetEngines, fleetDisabledTitle } from "#lib/engines/fleet-engines.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { autoCopyText } from "#lib/utils/clipboard.ts";
  import { formatDateTime } from "#lib/utils/format.ts";
  import ProviderLoginFlow from "./ProviderLoginFlow.svelte";

  type Props = {
    accountId?: number;
    accountLabel?: string;
    accountManagement?: boolean;
    /** Engines offered. One entry hides the engine picker entirely. */
    allowedEngines?: AuthEngine[];
    defaultEngine?: AuthEngine;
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
  /** Pressed with nothing to upload: the field says so and takes the focus (INT-2). */
  let asked = $state(false);
  function missing(field: "apikey" | "payload"): void {
    asked = true;
    document.getElementById(`${idPrefix}-seed-upload-${field}`)?.focus();
  }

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
        missing("apikey");
        return "empty";
      }
      // The server rejects a bare string for codex but wraps one for claude, so
      // codex gets its envelope here.
      trimmed = JSON.stringify({ OPENAI_API_KEY: key });
    } else {
      trimmed = payload.trim();
      if (!trimmed) {
        missing("payload");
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

  const UPLOAD_HINTS: Record<AuthEngine, string> = {
    codex: "The content of ~/.codex/auth.json on a machine that is signed in.",
    claude: "From a signed-in Claude Code, or a genuine Anthropic API key.",
    grok: "Only a sign-in that nothing else uses.",
    kimi: "Only a sign-in that nothing else uses.",
  };
  const authTitles: Record<AuthEngine, string> = {
    codex: "ChatGPT session auth JSON", claude: "Claude credentials JSON or API key",
    grok: "Grok subscription sign-in JSON", kimi: "Kimi Code subscription sign-in JSON",
  };
  const authExamples: Record<AuthEngine, string> = {
    codex: '{ "tokens": { "access_token": "…", "refresh_token": "…" }, … }',
    claude: '{ "claudeAiOauth": { "accessToken": "sk-ant-oat…" } }',
    grok: '{ "https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828": { "auth_mode": "oidc", "key": "<access-token>", "refresh_token": "<refresh-token>", "oidc_issuer": "https://auth.x.ai", "oidc_client_id": "b1a00492-073a-47ea-816f-4c329264a828", "expires_at": "2026-10-01T11:00:00Z", "create_time": "2026-10-01T10:00:00Z", "user_id": "<user-id>" } }',
    kimi: '{ "kimi_code": { "access_token": "…", "refresh_token": "…", "expires_at": 1794470400, "expires_in": 900, "scope": "kimi-code", "token_type": "Bearer" }, "device_id": "0123456789abcdef0123456789abcdef", "oauth_host": "https://auth.kimi.com", "base_url": "https://api.kimi.com/coding/v1", "last_refresh": "2026-11-12T09:00:00Z" }',
  };
</script>

<div class="space-y-5">
  {#if engineOff}
    <Alert variant="warning">
      <AlertTitle>{engineLabel(engine)} is disabled fleet-wide</AlertTitle>
      <AlertDescription>Switch it on under Settings › Engines first. Stored credentials are kept.</AlertDescription>
    </Alert>
  {/if}

  {#if usableEngines.length > 1}
    <RadioGroup value={engine} onValueChange={(value) => (engine = value as AuthEngine)} aria-label="Engine" disabled={busy || seedCmd.isPending} class="grid-cols-2">
      {#each usableEngines as option (option)}
        <RadioGroupPrimitive.Item value={option} class="flex min-h-11 items-center gap-2.5 rounded-lg border px-3 text-left text-body font-medium text-muted-foreground outline-hidden transition-[border-color,background-color,color,transform] duration-operator hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-50 data-[state=checked]:border-primary data-[state=checked]:bg-accent/60 data-[state=checked]:text-foreground">
          {#snippet children({ checked })}
            <EngineMark engine={option} class="h-[1.125rem] w-[1.125rem]" />
            <span class="min-w-0 flex-1 truncate">{engineLabel(option)}</span>
            {#if checked}<Check class="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />{/if}
          {/snippet}
        </RadioGroupPrimitive.Item>
      {/each}
    </RadioGroup>
  {/if}

  {#if result}
    <Alert variant={result.state === "failed" ? "destructive" : result.state === "verified" ? "default" : "warning"} class="animate-arrive">
      <AlertTitle>{engineLabel(result.engine)} credentials {result.state === "verified" ? "verified" : result.state === "failed" ? "failed verification" : "pending verification"}</AlertTitle>
      <AlertDescription>
        {#if result.state === "failed"}The provider refused them. They are stored but not used; check the value and upload again.
        {:else if result.state !== "verified"}Stored, but not confirmed yet. They count once the check is through.
        {:else if !result.signIn}Stored and confirmed by the provider.
        {:else if result.signIn.mode === "renew"}Signed in again{result.signIn.label ? ` as ${result.signIn.label}` : ""}.
        {:else if result.signIn.created}Signed in and added{result.signIn.label ? ` ${result.signIn.label}` : " the account"}.
        {:else}This sign-in belongs to {result.signIn.label ?? "an account"} already in the pool, so that existing account was refreshed instead of adding a new one.{/if}
      </AlertDescription>
    </Alert>
  {/if}

  {#if taskError}
    <Alert variant="destructive"><AlertTitle>Could not complete this step</AlertTitle><AlertDescription>{taskError}</AlertDescription></Alert>
  {/if}

  <Tabs.Root value={activeTab} onValueChange={(v) => { methodChosen = true; activeTab = v as Method; }}>
    <Tabs.List class="-ml-1 flex flex-wrap justify-start" aria-label="How to connect {engineLabel(engine)}">
      {#if signInFirst}<Tabs.Trigger value="signin">Sign in here</Tabs.Trigger>{/if}
      <Tabs.Trigger value="upload">Upload</Tabs.Trigger>
      <Tabs.Trigger value="command">One-time command</Tabs.Trigger>
      {#if !signInFirst}<Tabs.Trigger value="signin">Sign in here</Tabs.Trigger>{/if}
      {#if offerWrapperAdd}<Tabs.Trigger value="wrapper"><span class="font-mono">{ENGINE_META[engine].command}</span> command</Tabs.Trigger>{/if}
    </Tabs.List>

    <Tabs.Content value="signin" class="pt-4">
      {#key engine}
        <ProviderLoginFlow
          {engine}
          heading={hideActions ? "h4" : "h3"}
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

    <Tabs.Content value="upload" class="space-y-4 pt-4">
      {#if engine === "codex"}
        <RadioGroup value={uploadMode} onValueChange={(v) => (uploadMode = v as UploadMode)} aria-label="Credential type" class="flex flex-wrap gap-x-5 gap-y-2">
          <label class="flex items-center gap-2 text-body pointer-coarse:-ml-3 pointer-coarse:gap-0"><RadioGroupItem value="chatgpt" />ChatGPT session</label>
          <label class="flex items-center gap-2 text-body pointer-coarse:-ml-3 pointer-coarse:gap-0"><RadioGroupItem value="apikey" />API key</label>
        </RadioGroup>
      {/if}

      {#if isApiKeyMode}
        <FormField id="{idPrefix}-seed-upload-apikey" label="OpenAI API key" hint="Stored as the fleet's Codex credential." error={asked && !apiKey.trim() ? "Paste the key." : undefined}>
          {#snippet children(field)}<Input id="{idPrefix}-seed-upload-apikey" type="password" bind:value={apiKey} autocomplete="new-password" placeholder="sk-…" aria-describedby={field.describedBy} aria-invalid={field.invalid} />{/snippet}
        </FormField>
      {:else}
        <FormField id="{idPrefix}-seed-upload-payload" label={authTitles[engine]} hint={UPLOAD_HINTS[engine]} error={asked && !payload.trim() ? "Paste the content, or choose the file." : undefined}>
          {#snippet children(field)}<Textarea id="{idPrefix}-seed-upload-payload" class="h-32 font-mono text-body-sm" placeholder={authExamples[engine]} spellcheck={false} autocapitalize="none" aria-describedby={field.describedBy} aria-invalid={field.invalid} bind:value={payload} />{/snippet}
        </FormField>
        <div class="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <Label for="{idPrefix}-seed-upload-file">Or choose a credentials file</Label>
          <input
            id="{idPrefix}-seed-upload-file"
            type="file"
            accept=".json,.txt,text/plain,application/json"
            class="min-h-8 min-w-0 max-w-full rounded-md text-body-sm text-muted-foreground file:mr-3 file:min-h-8 file:cursor-pointer file:rounded-md file:border-0 file:bg-secondary file:px-3 file:py-1 file:font-medium file:text-foreground"
            disabled={fileBusy || busy}
            onchange={handleFile}
          />
          <span role="status" class="text-body-sm text-muted-foreground empty:hidden">{fileBusy ? "Reading file…" : ""}</span>
        </div>
        {#if engine === "grok"}
          <MoreOptions keep label="Why a separate sign-in">
            <p class="text-body-sm text-muted-foreground">
              Subscription sign-in credentials include refresh material, and xAI replaces it on every refresh: a <code class="font-mono">~/.grok/auth.json</code> that a native <code class="font-mono">grok</code> still uses breaks whichever copy refreshes second. Signing in here, <code class="font-mono">cgx login</code> and the one-time command each make a sign-in of their own. An xAI API key or an access token alone is not accepted.
            </p>
          </MoreOptions>
        {:else if engine === "kimi"}
          <MoreOptions keep label="Why a separate sign-in">
            <p class="text-body-sm text-muted-foreground">The server is the only refresher, so a sign-in another CLI still uses would break. <code class="font-mono">ckx login</code> and the one-time command sign in on their own in a throwaway <code class="font-mono">KIMI_CODE_HOME</code>, upload <code class="font-mono">credentials/kimi-code.json</code> with its <code class="font-mono">device_id</code> and delete that home.</p>
          </MoreOptions>
        {/if}
      {/if}

      {#if footer}
        {@render footer({ busy, submit: submitUpload })}
      {:else if !hideActions}
        <Button onclick={submitUpload} disabled={busy || engineOff}>{busy ? "Uploading…" : "Upload credentials"}</Button>
      {/if}
    </Tabs.Content>

    <Tabs.Content value="command" class="space-y-4 pt-4">
      {#if command}
        <ReadonlyCodeBlock id="{idPrefix}-seed-cmd-output" label="One-time command" value={command} wrap rows={3} expiresAt={commandExpiresAt ? formatDateTime(commandExpiresAt) : undefined} />
      {:else}
        <p class="text-body text-muted-foreground">{engine === "grok" || engine === "kimi" ? `Run it once in a terminal on any machine. It asks you to sign in to ${engineLabel(engine)} and sends that sign-in here.` : `Run it once on a machine that is signed in to ${engineLabel(engine)}. It sends that sign-in here.`}</p>
      {/if}
      {#if engine === "grok"}
        <MoreOptions keep label="What the command does">
          <p class="text-body-sm text-muted-foreground">It runs <code class="font-mono">grok login --device-auth</code> in a throwaway home and uploads that sign-in, never the existing <code class="font-mono">~/.grok/auth.json</code>. <code class="font-mono">GROK_SEED_AUTH_PATH=/path/auth.json</code> uploads an existing one instead; nothing else may use it afterwards.</p>
        </MoreOptions>
      {:else if engine === "kimi"}
        <MoreOptions keep label="What the command does">
          <p class="text-body-sm text-muted-foreground">It runs a device sign-in in a throwaway <code class="font-mono">KIMI_CODE_HOME</code>, uploads the credentials with the device ID and removes that home. The server renews them.</p>
        </MoreOptions>
      {/if}
      <Button variant={command || hideActions ? "outline" : "default"} onclick={generateCommand} disabled={seedCmd.isPending || engineOff}>{seedCmd.isPending ? "Generating…" : command ? "Regenerate" : "Generate"}</Button>
    </Tabs.Content>

    {#if offerWrapperAdd}
      <Tabs.Content value="wrapper" class="space-y-4 pt-4">
        <ReadonlyCodeBlock id="{idPrefix}-wrapper-add-cmd" label="Run on a host" value={wrapperCommand} rows={1} />
        <p class="text-body-sm text-muted-foreground">On a trusted host that already has <code class="font-mono">{ENGINE_META[engine].command}</code>. The account appears here when it is done.</p>
        <MoreOptions keep label="What the command does">
          <p class="text-body-sm text-muted-foreground">It signs in inside a private directory, enrolls the {engine === "codex" ? "ChatGPT subscription (not an API key)" : "subscription"} as its own account and removes the directory. The host's own sign-in and its running sessions stay as they are. A sign-in that is already in the pool is refreshed instead. The name above is not sent along; rename the account here afterwards. <code class="font-mono">{ENGINE_META[engine].command} accounts list</code> checks it on the host.</p>
        </MoreOptions>
      </Tabs.Content>
    {/if}
  </Tabs.Root>
</div>
