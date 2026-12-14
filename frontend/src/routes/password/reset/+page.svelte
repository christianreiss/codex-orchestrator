<script lang="ts">
  import { page } from "$app/state";
  import { resolve } from "$app/paths";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  // Not from the page barrel, which would add every page component to the sign-in download.
  import AuthShell from "#lib/components/page/AuthShell.svelte";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Alert, AlertDescription } from "#lib/components/ui/alert/index.ts";
  import { ApiError } from "#lib/api/client.ts";
  import { resetPassword } from "#lib/api/account.ts";

  const token = $derived(page.url.searchParams.get("token")?.trim() ?? "");
  let newPassword = $state("");
  let confirmPassword = $state("");
  let submitting = $state(false);
  let complete = $state(false);
  let confirmError = $state<string | null>(null);
  let error = $state<string | null>(null);
  /** The server refused the token: expired, already used or unknown. The form cannot succeed. */
  let tokenRefused = $state(false);

  async function submit() {
    error = null;
    confirmError = null;
    if (!token) {
      error = "This reset link is missing its token.";
      return;
    }
    if (newPassword !== confirmPassword) {
      confirmError = "Password confirmation does not match.";
      return;
    }
    submitting = true;
    try {
      await resetPassword({
        token,
        new_password: newPassword,
        confirm_password: confirmPassword,
      });
      complete = true;
      newPassword = "";
      confirmPassword = "";
    } catch (err) {
      if (err instanceof ApiError && err.code === "reset_token_invalid") tokenRefused = true;
      else error = err instanceof ApiError ? err.message : "Could not reset the password.";
    } finally {
      submitting = false;
    }
  }

</script>

<AuthShell title="Choose a new password" description="Reset links are single-use and expire after 60 minutes.">
  <div class="space-y-4">
    {#if error && !tokenRefused}
      <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>
    {/if}

    {#if complete}
      <Alert><AlertDescription>Your password has been reset. You can now sign in.</AlertDescription></Alert>
      <Button href={resolve("login")} class="w-full">Return to sign in</Button>
    {:else if tokenRefused}
      <Alert variant="destructive"><AlertDescription>This reset link has expired, was already used or is not valid. Request a new one.</AlertDescription></Alert>
      <Button href={resolve("login?reset=1")} class="w-full">Request a new link</Button>
      <Button variant="link" class="w-full" href={resolve("login")}>Back to sign in</Button>
    {:else if !token}
      <Alert variant="destructive"><AlertDescription>This reset link is missing its token. Request a new password reset link from the sign-in page.</AlertDescription></Alert>
      <Button href={resolve("login")} class="w-full">Return to sign in</Button>
    {:else}
      <form class="space-y-4" onsubmit={(event) => { event.preventDefault(); void submit(); }}>
        <FormField id="new-password" label="New password" hint="Use at least 12 characters.">
          <Input id="new-password" type="password" autocomplete="new-password" minlength={12} required bind:value={newPassword} aria-describedby="new-password-hint" />
        </FormField>
        <FormField id="confirm-password" label="Confirm new password" error={confirmError ?? undefined}>
          <Input id="confirm-password" aria-invalid={!!confirmError} aria-describedby={confirmError ? "confirm-password-error" : undefined} type="password" autocomplete="new-password" minlength={12} required bind:value={confirmPassword} />
        </FormField>
        <Button type="submit" class="w-full" disabled={submitting || !token}>
          {submitting ? "Resetting…" : "Reset password"}
        </Button>
      </form>
      <Button variant="link" class="w-full" href={resolve("login")}>Back to sign in</Button>
    {/if}
  </div>

</AuthShell>
