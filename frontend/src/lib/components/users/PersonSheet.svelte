<script lang="ts">
  /** One person: a new account, or the changes to an existing one. Closing with unsaved changes asks first. */
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import Initials from "#lib/components/access/Initials.svelte";
  import PasswordFields from "#lib/components/access/PasswordFields.svelte";
  import SideSheet from "#lib/components/access/SideSheet.svelte";
  import { DraftGuard, MoreOptions, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Label } from "#lib/components/ui/label/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { USER_ROLES, type AdminUser, type AdminUserPayload, type UserRole } from "#lib/api/types.ts";
  import { askDiscard } from "#lib/utils/discard.svelte.ts";
  import { createUserSchema, editUserSchema, ROLE_OPTIONS } from "./userSchema";
  import { isOwner, personName, ROLE_LINE } from "./roles";

  type Props = {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    /** Who is edited; null adds somebody new. */
    person: AdminUser | null;
    /** Whether the caller may grant Owner; the server refuses it otherwise. An owner keeps the role. */
    canGrantOwner: boolean;
    submitting?: boolean;
    serverError?: string | null;
    onSubmit: (payload: AdminUserPayload) => void | Promise<void>;
    onDelete: (person: AdminUser) => void;
  };
  let { open, onOpenChange, person, canGrantOwner, submitting = false, serverError = null, onSubmit, onDelete }: Props = $props();

  /** Keeps every role the server still lists: falling back to "user" would demote the person on save. */
  const seedRole = (level: string | null | undefined): UserRole => ((USER_ROLES as readonly string[]).includes(level ?? "") ? (level as UserRole) : "user");
  const seed = () => ({ name: person?.name ?? "", username: person?.username ?? "", email: person?.email ?? "", access_level: person ? seedRole(person.access_level) : ("viewer" as UserRole), active: person?.active ?? true, password: "", password_confirm: "" });

  let form = $state(seed());
  let errors = $state<Record<string, string>>({});
  let more = $state(false);
  let usernameTyped = $state(false);
  $effect(() => {
    if (open) { form = seed(); errors = {}; more = false; usernameTyped = false; }
  });

  const dirty = $derived(open && JSON.stringify(form) !== JSON.stringify(seed()));
  async function requestOpenChange(next: boolean): Promise<void> {
    if (!next && (submitting || (dirty && !(await askDiscard(person ? "Discard your changes to this person?" : "Discard the new person?"))))) return;
    onOpenChange(next);
  }

  /** The part before the @ is nearly always the username wanted, until somebody types another. */
  function suggestUsername(): void {
    if (!person && !usernameTyped) form.username = (form.email.split("@")[0] ?? "").toLowerCase().replace(/[^a-z0-9._-]/g, "");
  }

  async function submit(): Promise<void> {
    const parsed = (person ? editUserSchema(person) : createUserSchema).safeParse({ ...form, username: form.username.toLowerCase().trim() });
    if (!parsed.success) {
      errors = {};
      for (const issue of parsed.error.issues) errors[String(issue.path[0] ?? "_")] ??= issue.message;
      if (person && (errors.password || errors.password_confirm)) more = true;
      return;
    }
    errors = {};
    const { name, username, email, access_level, active, password } = parsed.data;
    // Creating needs name and email; an edit leaves out what was left blank.
    await onSubmit({ name: name || undefined, username, email: email || undefined, access_level, active, ...(password ? { password } : {}) });
  }

  // User has exactly the rights of Viewer: it is listed only for somebody who still has it.
  const roles = $derived(ROLE_OPTIONS.filter((role) => (role.value !== "owner" || canGrantOwner || isOwner(person?.access_level)) && (role.value !== "user" || (person !== null && seedRole(person.access_level) === "user"))));
  const called = $derived(person ? personName(person) : "");
</script>

{#snippet signIn()}
  <div class="flex min-h-9 items-center justify-between gap-4">
    <Label for="user-active">Can sign in</Label>
    <Switch id="user-active" checked={form.active} onCheckedChange={(next) => (form.active = Boolean(next))} disabled={submitting} />
  </div>
{/snippet}
{#snippet passwords(label: string)}
  <PasswordFields id="user-password" {label} bind:password={form.password} bind:confirm={form.password_confirm} errors={{ password: errors.password, confirm: errors.password_confirm }} disabled={submitting} />
{/snippet}

<DraftGuard {dirty} />
<SideSheet {open} onOpenChange={requestOpenChange} title={person ? called : "Add person"} leading={person ? avatar : undefined} about={person ? about : undefined} onsubmit={() => void submit()}>
  <FormField id="user-name" label="Name" error={errors.name}>
    {#snippet children(f)}<Input id="user-name" autocomplete="off" bind:value={form.name} disabled={submitting} aria-invalid={f.invalid} aria-describedby={f.describedBy} />{/snippet}
  </FormField>
  <FormField id="user-email" label="Email" error={errors.email}>
    {#snippet children(f)}<Input id="user-email" type="email" autocomplete="off" bind:value={form.email} oninput={suggestUsername} disabled={submitting} aria-invalid={f.invalid} aria-describedby={f.describedBy} />{/snippet}
  </FormField>
  <FormField id="user-username" label="Username" error={errors.username}>
    {#snippet children(f)}<Input id="user-username" autocomplete="off" autocapitalize="off" spellcheck={false} bind:value={form.username} oninput={() => (usernameTyped = true)} disabled={submitting} aria-invalid={f.invalid} aria-describedby={f.describedBy} />{/snippet}
  </FormField>
  <FormField id="user-role" label="Role" hint={ROLE_LINE[form.access_level]}>
    {#snippet children(f)}<SimpleSelect id="user-role" class="w-full" options={roles} bind:value={() => form.access_level, (role) => (form.access_level = role as UserRole)} disabled={submitting} aria-describedby={f.describedBy} />{/snippet}
  </FormField>
  {#if person}
    {@render signIn()}
    <MoreOptions label="Set a new password" bind:open={more}>{@render passwords("New password")}</MoreOptions>
  {:else}
    {@render passwords("Password")}
    <MoreOptions bind:open={more} summary={form.active ? "can sign in" : "cannot sign in yet"}>{@render signIn()}</MoreOptions>
  {/if}
  {#if serverError}<p role="alert" class="rounded-lg bg-destructive-muted px-4 py-3 text-body-sm text-destructive-muted-foreground">{serverError}</p>{/if}

  {#snippet footer()}
    {#if person}<Button variant="ghost" class="-ml-3 mr-auto hover:text-destructive" disabled={submitting} onclick={() => onDelete(person)}><Trash2 class="h-4 w-4" aria-hidden="true" />Delete person</Button>{/if}
    <Button variant="outline" onclick={() => requestOpenChange(false)} disabled={submitting}>Cancel</Button>
    <Button type="submit" disabled={submitting || (!!person && !dirty)}>{submitting ? "Saving…" : person ? "Save changes" : "Add person"}</Button>
  {/snippet}
</SideSheet>

{#snippet avatar()}<Initials name={called} quiet={!person?.active} class="h-10 w-10 text-body-sm" />{/snippet}
{#snippet about()}{#if person?.last_login_at}Last sign-in <Timestamp value={person.last_login_at} />{:else}Has never signed in{/if}{/snippet}
