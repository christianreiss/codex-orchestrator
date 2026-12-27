<script lang="ts">
  /** Sign-in, one thing at a time: a passkey at once where there is one, else the name, then the passkey or the password. */
  import { onMount, tick } from "svelte";
  import { fade } from "svelte/transition";
  import Fingerprint from "@lucide/svelte/icons/fingerprint";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import { requestPasswordReset } from "#lib/api/account.ts";
  import { api, ApiError } from "#lib/api/client.ts";
  import { authenticatePasskey, type PublicKeyAuthenticationJSON, type PublicKeyAuthenticationOptionsJSON } from "#lib/components/account/webauthn.ts";
  // Not from the page barrel, which would add every page component to the sign-in download.
  import AuthShell from "#lib/components/page/AuthShell.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { authActions, authStore } from "#lib/stores/auth.ts";
  import { motionMs } from "#lib/utils/motion.ts";

  type Phase = "username" | "password" | "passkey" | "reset" | "sent";

  let phase = $state<Phase>("username");
  let username = $state("");
  let password = $state("");
  let busy = $state(false);
  /** What went wrong, and whether the field above it is to blame. */
  let problem = $state<{ text: string; field: boolean } | null>(null);
  let passkeySupported = $state(false);
  /** The server answers a passkey request without a name: one account, with a passkey. */
  let nameless = $state(false);
  /** The browser asks for the passkey right now. */
  let asking = $state(false);
  /** Only the latest attempt may change the page; an abandoned one may still sign in. */
  let attempt = 0;
  let form = $state<HTMLFormElement>();

  const name = $derived(username.trim());
  /** Without a mail server a reset link goes nowhere, so the page names what works. Unknown (`null`) keeps the form. */
  const noEmailReset = $derived($authStore.passwordReset === "unavailable");
  const waiting = $derived(asking && phase === "username");
  const title = $derived(phase === "reset" ? "Reset password" : phase === "sent" ? "Check your email" : "Sign in");

  /** `?next=` is a base-relative path; anything but a single-slash path is dropped, so it cannot become an open redirect. */
  function landing(): string {
    const next = page.url.searchParams.get("next");
    return resolve(next && /^\/(?!\/)/.test(next) && !next.includes("\\") ? next.slice(1) : "dashboard");
  }

  onMount(() => {
    // Signed in, now or already: on to the console.
    const unsubscribe = authStore.subscribe((session) => {
      if (session.authenticated && !session.loading) void goto(landing(), { replace: true });
    });
    passkeySupported = typeof PublicKeyCredential !== "undefined";
    // `?reset=1` is the "Request a new link" target of an expired reset link.
    if (page.url.searchParams.get("reset") === "1") show("reset");
    else {
      show("username");
      if (passkeySupported) void passkeyAtOnce();
    }
    return unsubscribe;
  });

  function show(next: Phase) {
    phase = next;
    problem = null;
    void tick().then(() => form?.querySelector<HTMLElement>("[data-first]")?.focus());
  }

  function start(over: "username" | "reset") {
    attempt++;
    asking = busy = false;
    password = "";
    show(over);
  }

  function fail(text: string, field = false) {
    problem = { text, field };
    if (field) void tick().then(() => { const input = form?.querySelector<HTMLInputElement>("[data-first]"); input?.focus(); input?.select(); });
  }

  const reason = (cause: unknown, otherwise: string) => (cause instanceof ApiError ? cause.message : otherwise);

  async function next() {
    if (!name) return fail("Enter your username.", true);
    busy = true;
    try {
      const { methods } = await api.post<{ methods: ("password" | "passkey")[] }>("/admin/auth/login/method", { username: name });
      show(passkeySupported && methods.includes("passkey") ? "passkey" : "password");
    } catch (cause) {
      // A refused address cannot sign in either; any other failure still allows a password.
      if (!(cause instanceof ApiError && cause.status === 429)) show("password");
      if (cause instanceof ApiError) fail(cause.message);
    } finally {
      busy = false;
    }
  }

  async function signIn() {
    if (!password) return fail("Enter your password.", true);
    busy = true;
    problem = null;
    try {
      await authActions.login({ username: name, password, method: "password" });
    } catch (cause) {
      busy = false;
      fail(reason(cause, "Sign-in failed."), cause instanceof ApiError && cause.status < 429);
    }
  }

  const passkeyOptions = () => api.post<PublicKeyAuthenticationOptionsJSON>("/admin/auth/passkey/login/options", name ? { username: name } : {});

  /** With one account the server knows whose passkey to ask for, so nothing has to be typed. */
  async function passkeyAtOnce() {
    const options = await passkeyOptions().catch(() => null);
    if (!options?.challenge || phase !== "username" || name || $authStore.authenticated) return;
    nameless = true;
    await signInWithPasskey(options);
  }

  async function signInWithPasskey(offered?: PublicKeyAuthenticationOptionsJSON) {
    const mine = ++attempt;
    const account = name ? { username: name } : {};
    asking = true;
    problem = null;
    let response: PublicKeyAuthenticationJSON | undefined;
    try {
      response = await authenticatePasskey(offered ?? await passkeyOptions());
      await api.post("/admin/auth/passkey/login", { response, ...account });
      await authActions.refresh();
    } catch (cause) {
      if (mine !== attempt) return;
      asking = false;
      if (phase === "username") show("username");
      // Closing a request nobody asked for is no error.
      if (offered && !response) return;
      const cancelled = cause instanceof Error && ["NotAllowedError", "AbortError"].includes(cause.name);
      fail(cancelled ? "No passkey was used. Try again." : cause instanceof Error ? cause.message : "Passkey sign-in failed.");
    }
  }

  async function sendLink() {
    if (!name) return fail("Enter your username or email.", true);
    busy = true;
    problem = null;
    try {
      await requestPasswordReset({ username: name });
      show("sent");
    } catch (cause) {
      fail(reason(cause, "Could not request a reset link."));
    } finally {
      busy = false;
    }
  }

  function submit(event: SubmitEvent) {
    event.preventDefault();
    if (busy || asking) return;
    if (phase === "username") void next();
    else if (phase === "password") void signIn();
    else if (phase === "passkey") void signInWithPasskey();
    else if (phase === "reset") void sendLink();
  }
</script>

{#snippet fault()}
  <p id="auth-problem" role="alert" class="text-body-sm text-destructive empty:hidden">{problem?.text ?? ""}</p>
{/snippet}

{#snippet quiet(label: string, onclick: () => void)}
  <Button variant="link" size="sm" class="px-0" {onclick}>{label}</Button>
{/snippet}

{#snippet who()}
  <div class="flex min-h-11 items-center justify-between gap-3 rounded-md bg-muted px-3 py-1 text-body-lg">
    <span class="min-w-0 truncate font-medium" title={name}>{name}</span>
    <Button variant="link" size="sm" class="shrink-0 px-0" aria-label="Not you? Use a different username" onclick={() => start("username")}>Not you?</Button>
  </div>
{/snippet}

{#snippet passkeyButton(variant: "default" | "outline")}
  <Button type={variant === "default" ? "submit" : "button"} {variant} size="lg" class="w-full" disabled={asking || busy} data-first={variant === "default" || undefined} onclick={variant === "outline" ? () => void signInWithPasskey() : undefined}>
    <Fingerprint class="h-5 w-5" aria-hidden="true" /> {asking ? "Waiting for your passkey…" : "Sign in with passkey"}
  </Button>
{/snippet}

<AuthShell {title} steady>
  <form bind:this={form} class="[&_input:not(.sr-only)]:h-11 [&_input]:text-body-lg" novalidate aria-busy={busy || asking} onsubmit={submit}>
    {#key waiting ? "waiting" : phase}
      <div class="space-y-4" in:fade={{ duration: motionMs(160) }}>
        {#if waiting}
          <div class="flex flex-col items-center gap-3 py-4 text-center" role="status">
            <span class="grid h-14 w-14 place-items-center rounded-full bg-accent text-accent-foreground"><Fingerprint class="h-7 w-7" aria-hidden="true" /></span>
            <span class="text-body-lg">Waiting for your passkey…</span>
          </div>
          <div class="flex justify-center">{@render quiet("Use your username instead", () => start("username"))}</div>

        {:else if phase === "username"}
          <FormField id="username" label="Username">
            <Input id="username" data-first autocomplete="username" autocapitalize="none" spellcheck="false" bind:value={username} aria-invalid={problem?.field || undefined} aria-describedby="auth-problem" />
            {@render fault()}
          </FormField>
          <Button type="submit" size="lg" class="w-full" disabled={busy}>{busy ? "Checking…" : "Continue"}</Button>
          {#if nameless}{@render passkeyButton("outline")}{/if}

        {:else if phase === "password"}
          {@render who()}
          <!-- For password managers: which name the password belongs to. -->
          <input type="text" autocomplete="username" value={name} readonly tabindex="-1" aria-hidden="true" class="sr-only" />
          <FormField id="password" label="Password">
            <Input id="password" data-first type="password" autocomplete="current-password" bind:value={password} aria-invalid={problem?.field || undefined} aria-describedby="auth-problem" />
            {@render fault()}
          </FormField>
          <Button type="submit" size="lg" class="w-full" disabled={busy}>{busy ? "Signing in…" : "Sign in"}</Button>
          <div class="flex flex-wrap items-center justify-between gap-x-4">
            {#if passkeySupported}{@render quiet("Use a passkey instead", () => show("passkey"))}{/if}
            {@render quiet("Forgot password?", () => start("reset"))}
          </div>

        {:else if phase === "passkey"}
          {@render who()}
          {@render passkeyButton("default")}
          {@render fault()}
          <div class="flex flex-wrap items-center justify-between gap-x-4">
            {@render quiet("Use your password instead", () => { attempt++; asking = false; show("password"); })}
            {@render quiet("Lost your passkey?", () => start("reset"))}
          </div>

        {:else if phase === "sent"}
          <p class="text-body" role="status">If an active account matches <strong class="break-words font-medium">{name}</strong>, a reset link has been sent to its email address.</p>
          <div class="flex flex-wrap items-center justify-between gap-x-4">
            {@render quiet("Back to sign in", () => start("username"))}
            {@render quiet("Send another link", () => start("reset"))}
          </div>

        {:else if noEmailReset}
          <p class="text-body text-muted-foreground">Email is not set up on this server, so no reset link can be sent.</p>
          <dl class="space-y-4 text-body" data-testid="reset-without-email">
            <div class="space-y-0.5">
              <dt class="font-medium">Ask another owner</dt>
              <dd class="text-body-sm text-muted-foreground">They set a new password under People. Your passkeys stay, and while you have one, password sign-in stays off.</dd>
            </div>
            <div class="space-y-1.5">
              <dt class="font-medium">Or, for an owner, run this on the server</dt>
              <dd class="flex items-center gap-1 rounded-md bg-muted py-0.5 pl-3 pr-0.5">
                <code class="min-w-0 flex-1 break-words font-mono text-body-sm">bin/install.sh reset-owner-password</code>
                <CopyButton value="bin/install.sh reset-owner-password" size="icon-sm" variant="ghost" aria-label="Copy command" />
              </dd>
              <dd class="text-body-sm text-muted-foreground">It also removes the owner's passkeys and ends their sessions.</dd>
            </div>
          </dl>
          {@render quiet("Back to sign in", () => start("username"))}

        {:else}
          <FormField id="username" label="Username or email" hint={problem ? undefined : "A reset also removes your passkeys."}>
            {#snippet children(field)}
              <Input id="username" data-first autocomplete="username" autocapitalize="none" spellcheck="false" bind:value={username} aria-invalid={problem?.field || undefined} aria-describedby={field.describedBy ?? "auth-problem"} />
              {@render fault()}
            {/snippet}
          </FormField>
          <Button type="submit" size="lg" class="w-full" disabled={busy}>{busy ? "Sending…" : "Send reset link"}</Button>
          {@render quiet("Back to sign in", () => start("username"))}
        {/if}
      </div>
    {/key}
  </form>
</AuthShell>
