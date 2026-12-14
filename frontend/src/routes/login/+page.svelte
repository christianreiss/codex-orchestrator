<script lang="ts">
  import { onMount, tick } from "svelte";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  // Not from the page barrel, which would add every page component to the sign-in download.
  import AuthShell from "#lib/components/page/AuthShell.svelte";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Alert, AlertDescription } from "#lib/components/ui/alert/index.ts";
  import Fingerprint from "@lucide/svelte/icons/fingerprint";
  import { api, ApiError } from "#lib/api/client.ts";
  import { authenticatePasskey, type PublicKeyAuthenticationOptionsJSON } from "#lib/components/account/webauthn.ts";
  import { authActions, authStore } from "#lib/stores/auth.ts";
  import { requestPasswordReset } from "#lib/api/account.ts";

  let username = $state("");
  let password = $state("");
  let phase = $state<"username" | "password" | "passkey" | "reset">("username");
  let form: HTMLFormElement;
  let probing = $state(false);
  let submitting = $state(false);
  let error = $state<string | null>(null);
  let passkeySupported = $state(false);
  let autoPasskeyActive = $state(false);
  let resetRequested = $state(false);

  /** What the console offers; the same for every username, so both ways stay reachable. */
  type LoginMethodResponse = { methods: Array<"password" | "passkey"> };

  /**
   * Where to land after sign-in. `?next=` is a base-relative path (e.g.
   * `/setup`); anything that is not a single-slash path is dropped so the
   * parameter cannot become an open redirect.
   */
  function landing(): string {
    const next = page.url.searchParams.get("next");
    if (next && /^\/(?!\/)/.test(next) && !next.includes("\\")) return resolve(next.slice(1));
    return resolve("dashboard");
  }

  onMount(() => {
    // If we're already authenticated, bounce.
    let signedIn = false;
    const unsub = authStore.subscribe((s) => {
      signedIn = s.authenticated && !s.loading;
      if (s.authenticated && !s.loading) {
        void goto(landing(), { replace: true });
      }
    });
    // `?reset=1` is the "Request a new link" target of an expired reset link.
    if (page.url.searchParams.get("reset") === "1") phase = "reset";
    passkeySupported = typeof PublicKeyCredential !== "undefined";
    if (passkeySupported) {
      window.setTimeout(() => {
        if (!signedIn && phase === "username" && !username.trim()) {
          void submitPasskey(true);
        }
      }, 0);
    }
    return unsub;
  });

  function selectPhase(next: typeof phase) {
    phase = next;
    const selector = next === "password" ? "#password" : next === "passkey" ? "button[type=submit]" : "#username";
    void tick().then(() => {
      if (phase === next) form?.querySelector<HTMLElement>(selector)?.focus();
    });
  }

  async function probeMethod() {
    if (!username.trim()) {
      error = "Enter your username.";
      return;
    }
    error = null;
    probing = true;
    try {
      const res = await api.post<LoginMethodResponse>("/admin/auth/login/method", {
        username: username.trim(),
      });
      if (passkeySupported && res.methods.includes("passkey")) {
        selectPhase("passkey");
      } else {
        selectPhase("password");
      }
    } catch (err) {
      // A refused address cannot sign in either; any other failure still allows a password.
      if (!(err instanceof ApiError && err.status === 429)) selectPhase("password");
      if (err instanceof ApiError) error = err.message;
    } finally {
      probing = false;
    }
  }

  async function submitPassword() {
    error = null;
    submitting = true;
    try {
      await authActions.login({ username: username.trim(), password, method: "password" });
      void goto(landing(), { replace: true });
    } catch (err) {
      error = err instanceof ApiError ? err.message : "Sign-in failed.";
    } finally {
      submitting = false;
    }
  }

  async function submitPasskey(auto = false) {
    error = null;
    if (auto) {
      autoPasskeyActive = true;
      selectPhase("passkey");
    }
    submitting = true;
    try {
      const trimmedUsername = username.trim();
      const options = await api.post<PublicKeyAuthenticationOptionsJSON>(
        "/admin/auth/passkey/login/options",
        trimmedUsername ? { username: trimmedUsername } : {},
      );
      const response = await authenticatePasskey(options);
      await api.post(
        "/admin/auth/passkey/login",
        trimmedUsername ? { response, username: trimmedUsername } : { response },
      );
      await authActions.refresh();
      void goto(landing(), { replace: true });
    } catch (err) {
      if (auto) {
        phase = "username";
        error = null;
      } else {
        error = err instanceof Error ? err.message : "Passkey sign-in failed.";
      }
    } finally {
      submitting = false;
      autoPasskeyActive = false;
    }
  }

  async function submitResetRequest() {
    if (!username.trim()) {
      error = "Enter your username or email.";
      return;
    }
    error = null;
    submitting = true;
    try {
      await requestPasswordReset({ username: username.trim() });
      resetRequested = true;
    } catch (err) {
      error = err instanceof ApiError ? err.message : "Could not request a reset link.";
    } finally {
      submitting = false;
    }
  }


  function back(to: "username" | "reset") {
    selectPhase(to);
    password = "";
    error = null;
    resetRequested = false;
  }

  /**
   * Without a mail server a reset link goes nowhere, so the reset phase names
   * the paths that work instead of pretending to send one (D-1). Unknown
   * (`null`, an older server) keeps the email form.
   */
  const noEmailReset = $derived($authStore.passwordReset === "unavailable");
  const title = $derived(phase === "reset" ? "Reset password" : "Sign in");
  const description = $derived(
    phase === "reset"
      ? noEmailReset ? "Email is not set up on this server, so no reset link can be sent." : "Request a one-time reset link for your admin account."
      : "Authenticate to access the admin console.",
  );
</script>

<AuthShell {title} {description}>
  <div class="space-y-4">
    {#if error}
      <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>
    {/if}

    <form
      bind:this={form}
      aria-busy={submitting || probing}
      class="space-y-4"
      onsubmit={(e) => {
        e.preventDefault();
        if (phase === "username") void probeMethod();
        else if (phase === "password") void submitPassword();
        else if (phase === "passkey") void submitPasskey();
        else if (!noEmailReset) void submitResetRequest();
      }}
    >
      {#if phase === "reset" && noEmailReset}
        <div class="space-y-2 text-body-sm" data-testid="reset-without-email">
          <p>Another owner can set a new password for you under <strong>People</strong>. That keeps your passkeys, and while you have one, password sign-in stays off.</p>
          <p>
            Without another owner, run <code class="font-mono">bin/install.sh reset-owner-password</code> on the server.
            It sets a new password for an owner and removes that owner's passkeys and sessions.
          </p>
        </div>
      {:else if phase !== "passkey" || username.trim()}
        <FormField id="username" label={phase === "reset" ? "Username or email" : "Username"}>
          <Input id="username" type="text" autocomplete="username" required bind:value={username} disabled={phase !== "username" && phase !== "reset"} />
        </FormField>
      {/if}

      {#if phase === "reset" && resetRequested}
        <Alert>
          <AlertDescription>If an active account matches that username or email, a reset link has been sent to its registered email address.</AlertDescription>
        </Alert>
      {/if}

      {#if phase === "password"}
        <FormField id="password" label="Password">
          <Input id="password" type="password" autocomplete="current-password" required bind:value={password} />
        </FormField>
      {/if}

      {#if phase === "passkey"}
        <p class="text-body-sm text-muted-foreground">
          Use your registered passkey to sign in{#if username.trim()} as <strong>{username}</strong>{/if}.
        </p>
      {/if}

      {#if phase === "reset" && noEmailReset}
        <!-- Nothing to submit: the paths above do not run from this page. -->
      {:else if autoPasskeyActive}
        <div class="flex w-full items-center justify-center gap-2 rounded-md border border-input bg-muted px-4 py-2 text-body-sm text-muted-foreground">
          <Fingerprint class="h-4 w-4" /> Waiting for passkey…
        </div>
      {:else}
        <Button type="submit" class="w-full" disabled={submitting || probing}>
          {#if phase === "username"}{probing ? "Checking…" : "Continue"}
          {:else if phase === "password"}{submitting ? "Signing in…" : "Sign in"}
          {:else if phase === "reset"}{submitting ? "Sending…" : resetRequested ? "Send another link" : "Send reset link"}
          {:else}<Fingerprint class="h-4 w-4" /> Authenticate with passkey{/if}
        </Button>
      {/if}

      {#if phase === "password" && passkeySupported}
        <Button type="button" variant="outline" class="w-full" onclick={() => selectPhase("passkey")}>
          <Fingerprint class="h-4 w-4" /> Use a passkey instead
        </Button>
      {/if}

      {#if phase === "passkey" && !autoPasskeyActive && username.trim()}
        <Button type="button" variant="outline" class="w-full" onclick={() => selectPhase("password")}>
          Use your password instead
        </Button>
      {/if}

      {#if phase === "password" || phase === "passkey"}
        <Button type="button" variant="link" class="w-full" onclick={() => back("reset")}>
          {phase === "passkey" ? "Lost your passkey?" : "Forgot password?"}
        </Button>
      {/if}
      {#if phase !== "username"}
        <Button type="button" variant="link" class="w-full" onclick={() => back("username")}>
          {phase === "reset" ? "Back to sign in" : "Use a different username"}
        </Button>
      {/if}
    </form>
  </div>

</AuthShell>
