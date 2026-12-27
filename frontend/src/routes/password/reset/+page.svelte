<script lang="ts">
  /** The target of a mailed reset link: a new password, or why the link no longer works. */
  import { tick } from "svelte";
  import { fade } from "svelte/transition";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import { resetPassword } from "#lib/api/account.ts";
  import { ApiError } from "#lib/api/client.ts";
  import PasswordFields from "#lib/components/access/PasswordFields.svelte";
  // Not from the page barrel, which would add every page component to the sign-in download.
  import AuthShell from "#lib/components/page/AuthShell.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { PASSWORD_RULES } from "#lib/constants/password.ts";
  import { motionMs } from "#lib/utils/motion.ts";

  const token = $derived(page.url.searchParams.get("token")?.trim() ?? "");
  let password = $state("");
  let confirm = $state("");
  let errors = $state<{ password?: string; confirm?: string }>({});
  let error = $state("");
  let busy = $state(false);
  let outcome = $state<"done" | "refused" | null>(null);
  let next = $state<HTMLElement>();

  const view = $derived(outcome ?? (token ? "form" : "incomplete"));
  const TITLE = { form: "Choose a new password", done: "Password changed", refused: "This link no longer works", incomplete: "This link is incomplete" };

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (busy) return;
    error = "";
    const missing = PASSWORD_RULES.find((rule) => !rule.test(password));
    errors = missing ? { password: missing.label } : password !== confirm ? { confirm: "Type the same password again." } : {};
    if (errors.password || errors.confirm) {
      document.getElementById(errors.password ? "new-password" : "new-password-confirm")?.focus();
      return;
    }
    busy = true;
    try {
      await resetPassword({ token, new_password: password, confirm_password: confirm });
      settle("done");
    } catch (cause) {
      // Expired, already used or unknown: this form cannot succeed any more.
      if (cause instanceof ApiError && cause.code === "reset_token_invalid") settle("refused");
      else error = cause instanceof ApiError ? cause.message : "Could not reset the password.";
    } finally {
      busy = false;
    }
  }

  function settle(result: "done" | "refused") {
    outcome = result;
    password = confirm = "";
    void tick().then(() => next?.querySelector("a")?.focus());
  }
</script>

{#snippet back()}
  <Button variant="link" size="sm" class="px-0" href={resolve("login")}>Back to sign in</Button>
{/snippet}

<AuthShell title={TITLE[view]} steady>
  {#key view}
    <div bind:this={next} class="space-y-4" in:fade={{ duration: motionMs(160) }}>
      {#if view === "form"}
        <form class="space-y-4 [&_input]:h-11 [&_input]:text-body-lg" novalidate aria-busy={busy} onsubmit={submit}>
          <PasswordFields id="new-password" bind:password bind:confirm label="New password" confirmLabel="Confirm new password" {errors} disabled={busy} />
          <p role="alert" class="text-body-sm text-destructive empty:hidden">{error}</p>
          <Button type="submit" size="lg" class="w-full" disabled={busy}>{busy ? "Resetting…" : "Reset password"}</Button>
        </form>
        {@render back()}
      {:else if view === "done"}
        <p class="text-body" role="status">Your password has been reset.</p>
        <Button size="lg" class="w-full" href={resolve("login")}>Sign in</Button>
      {:else}
        <p class="text-body" role="alert">{view === "refused" ? "This reset link has expired, was already used or is not valid." : "This reset link is missing its token."} Request a new one.</p>
        <Button size="lg" class="w-full" href={resolve("login?reset=1")}>Request a new link</Button>
        {@render back()}
      {/if}
    </div>
  {/key}
</AuthShell>
