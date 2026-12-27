<script lang="ts">
  /**
   * The one-time claim of the server. `POST /admin/setup/owner` signs the new owner in, so the wizard
   * goes straight on. Every rule is checked here first, at its field; the server's refusal stands in the footer.
   */
  import { tick } from "svelte";
  import { z } from "zod";
  import PasswordFields from "#lib/components/access/PasswordFields.svelte";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { api, ApiError } from "#lib/api/client.ts";
  import { passwordSchema } from "#lib/constants/password.ts";
  import { authActions, authStore } from "#lib/stores/auth.ts";

  type Props = {
    ownerCreated: boolean;
    onCreated: () => void;
    /** Enter in a field runs the same path as the footer's button. */
    onSubmitRequested: () => void | Promise<void>;
  };
  let { ownerCreated, onCreated, onSubmitRequested }: Props = $props();

  const schema = z.object({
    name: z.string().trim().min(1, "Enter your name."),
    username: z
      .string()
      .trim()
      .min(3, "At least 3 characters.")
      .regex(/^[a-z0-9._-]+$/, "Lowercase letters, digits, dot, underscore and dash only."),
    email: z.string().trim().email("Enter a valid email address."),
    password: passwordSchema,
  });
  type Field = "name" | "username" | "email" | "password" | "confirm";
  const FIELDS: Record<Field, string> = { name: "owner-name", username: "owner-username", email: "owner-email", password: "owner-password", confirm: "owner-password-confirm" };

  let name = $state("");
  let username = $state("");
  /** The username follows the name until somebody types one. */
  let usernameTouched = $state(false);
  let email = $state("");
  let password = $state("");
  let confirm = $state("");
  let errors = $state<Partial<Record<Field, string>>>({});
  let submitting = $state(false);
  let failure = $state<string | null>(null);

  $effect(() => {
    if (!usernameTouched) username = name.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, ".").replace(/^\.|\.$/g, "");
  });

  export function isBusy(): boolean {
    return submitting;
  }
  export function problem(): string | null {
    return failure;
  }
  export function hasPendingInput(): boolean {
    return !ownerCreated && [name, email, password, confirm, usernameTouched && username].some(Boolean);
  }

  export async function submit(): Promise<boolean> {
    if (ownerCreated) return true;
    failure = null;
    const parsed = schema.safeParse({ name, username, email, password });
    const found: Partial<Record<Field, string>> = {};
    if (!parsed.success) for (const issue of parsed.error.issues) found[issue.path[0] as Field] ??= issue.message;
    if (password !== confirm) found.confirm = "Passwords do not match.";
    errors = found;
    const wrong = (Object.keys(FIELDS) as Field[]).find((field) => found[field]);
    if (!parsed.success || wrong) {
      await tick();
      if (wrong) document.getElementById(FIELDS[wrong])?.focus();
      return false;
    }
    submitting = true;
    try {
      await api.post("/admin/setup/owner", parsed.data);
      await authActions.refresh();
      onCreated();
      return true;
    } catch (err) {
      failure = err instanceof ApiError ? err.message : "The owner could not be created.";
      return false;
    } finally {
      submitting = false;
    }
  }
</script>

{#if ownerCreated}
  <p class="text-body">You are signed in as {$authStore.user?.name ?? $authStore.user?.username ?? "its owner"}.</p>
{:else}
  <form class="grid items-start gap-4 sm:grid-cols-2" novalidate onsubmit={(event) => { event.preventDefault(); void onSubmitRequested(); }}>
    <FormField id="owner-name" label="Full name" error={errors.name}>
      {#snippet children(f)}<Input id="owner-name" data-first bind:value={name} autocomplete="name" aria-describedby={f.describedBy} aria-invalid={f.invalid} />{/snippet}
    </FormField>
    <FormField id="owner-username" label="Username" error={errors.username}>
      {#snippet children(f)}<Input id="owner-username" bind:value={username} oninput={() => (usernameTouched = true)} autocomplete="username" autocapitalize="none" spellcheck={false} aria-describedby={f.describedBy} aria-invalid={f.invalid} />{/snippet}
    </FormField>
    <FormField id="owner-email" label="Email" error={errors.email} class="sm:col-span-2">
      {#snippet children(f)}<Input id="owner-email" type="email" bind:value={email} autocomplete="email" aria-describedby={f.describedBy} aria-invalid={f.invalid} />{/snippet}
    </FormField>
    <PasswordFields id="owner-password" bind:password bind:confirm {errors} disabled={submitting} />
    <!-- Enter submits from every field; the visible button is the wizard's own. -->
    <button type="submit" class="sr-only" tabindex="-1" aria-hidden="true">Create owner</button>
  </form>
{/if}
