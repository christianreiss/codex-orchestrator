<script lang="ts" module>
  export const emptyPassword = () => ({ current: "", next: "", confirm: "" });
</script>

<script lang="ts">
  /** Changes your password. The draft belongs to the page, so it is still there after the row was closed. */
  import { createMutation } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import PasswordFields from "#lib/components/access/PasswordFields.svelte";
  import { EditorForm } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { changePassword, requestPasswordReset } from "#lib/api/account.ts";
  import { passwordSchema } from "#lib/constants/password.ts";
  import { authStore } from "#lib/stores/auth.ts";

  let { draft = $bindable() }: { draft: ReturnType<typeof emptyPassword> } = $props();
  let errors = $state<{ current?: string; password?: string; confirm?: string }>({});
  const dirty = $derived(!!(draft.current || draft.next || draft.confirm));

  const change = createMutation<unknown, Error, ReturnType<typeof emptyPassword>>(() => ({
    mutationFn: ({ current, next, confirm }) => changePassword({ current_password: current, new_password: next, confirm_password: confirm }),
    onSuccess: () => { draft = emptyPassword(); toast.success("Password changed"); },
  }));
  function save(): void {
    const policy = passwordSchema.safeParse(draft.next);
    errors = {
      current: draft.current ? undefined : "Enter your current password.",
      password: policy.success ? undefined : (policy.error.issues[0]?.message ?? "Choose another password."),
      confirm: !draft.confirm ? "Repeat the new password." : draft.confirm === draft.next ? undefined : "Passwords do not match",
    };
    if (!errors.current && !errors.password && !errors.confirm) change.mutate($state.snapshot(draft));
  }

  let resetOpen = $state(false);
  const username = $derived($authStore.user?.username.trim() ?? "");
  const reset = createMutation<unknown, Error, string>(() => ({
    mutationFn: (name) => requestPasswordReset({ username: name }),
    onSuccess: () => { resetOpen = false; },
  }));
</script>

<EditorForm label="Change password" {dirty} pending={change.isPending} saved={change.isSuccess} savedLabel="Password changed" error={change.error} saveLabel="Change password" resetLabel="Clear" onSave={save} onReset={() => { draft = emptyPassword(); errors = {}; change.reset(); }}>
  <div class="space-y-4 sm:max-w-sm">
    <FormField id="current" label="Current password" error={errors.current}>
      {#snippet children(f)}<Input id="current" type="password" autocomplete="current-password" bind:value={draft.current} disabled={change.isPending} aria-invalid={f.invalid} aria-describedby={f.describedBy} />{/snippet}
    </FormField>
    <PasswordFields id="next" label="New password" confirmLabel="Confirm new password" bind:password={draft.next} bind:confirm={draft.confirm} {errors} disabled={change.isPending} />
  </div>
  <p class="text-body-sm text-muted-foreground" data-testid="password-change-scope">Your other sessions, paired phones and connected apps are then signed out.</p>
  {#snippet more()}
    <!-- Without a mail server the email would go nowhere (D-1). -->
    {#if $authStore.passwordReset !== "unavailable" && username}<Button type="button" variant="ghost" size="sm" onclick={() => { reset.reset(); resetOpen = true; }}>Forgot it? Reset by email</Button>{/if}
  {/snippet}
</EditorForm>
<!-- It never says whether there is an address: that would tell who has one. -->
{#if reset.isSuccess}<p role="status" class="mt-3 text-body-sm">Reset requested. The email arrives if a recovery address is set up.</p>{/if}

<ConfirmDialog
  bind:open={resetOpen}
  title="Reset your password by email?"
  description="A one-time token goes to the recovery address on file."
  confirmLabel="Send reset email"
  busy={reset.isPending}
  error={reset.error ? `Could not request a reset: ${reset.error.message}` : null}
  onConfirm={() => reset.mutate(username)}
/>
