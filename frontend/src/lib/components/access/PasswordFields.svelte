<script lang="ts">
  /** A new password, twice. Its rules tick off while it is typed; one eye shows both fields. */
  import Check from "@lucide/svelte/icons/check";
  import Circle from "@lucide/svelte/icons/circle";
  import Eye from "@lucide/svelte/icons/eye";
  import EyeOff from "@lucide/svelte/icons/eye-off";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { PASSWORD_RULES } from "#lib/constants/password.ts";
  import { cn } from "#lib/utils/cn.ts";

  type Props = { id: string; password: string; confirm: string; label?: string; confirmLabel?: string; errors?: { password?: string; confirm?: string }; disabled?: boolean };
  let { id, password = $bindable(), confirm = $bindable(), label = "Password", confirmLabel = "Confirm password", errors = {}, disabled = false }: Props = $props();

  let shown = $state(false);
  const type = $derived(shown ? "text" : "password");
  // No scolding while the second field is still being typed: it differs once it cannot become equal any more.
  const same = $derived(!password || !confirm ? null : confirm === password ? true : password.startsWith(confirm) ? null : false);
</script>

<FormField {id} {label} error={errors.password}>
  {#snippet children(f)}
    <div class="relative">
      <Input {id} {type} autocomplete="new-password" bind:value={password} {disabled} class="pr-10" aria-invalid={f.invalid} aria-describedby={cn(f.describedBy, `${id}-rules`)} />
      <button type="button" class="absolute right-0.5 top-1/2 grid h-8 w-8 -translate-y-1/2 place-items-center rounded-md text-muted-foreground outline-hidden transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring" aria-label={shown ? "Hide password" : "Show password"} onclick={() => (shown = !shown)}>
        {#if shown}<EyeOff class="h-4 w-4" aria-hidden="true" />{:else}<Eye class="h-4 w-4" aria-hidden="true" />{/if}
      </button>
    </div>
    <ul id="{id}-rules" class="space-y-0.5 pt-0.5 text-body-sm text-muted-foreground">
      {#each PASSWORD_RULES as rule (rule.label)}
        {@const ok = rule.test(password)}
        {@const Mark = ok ? Check : Circle}
        <li class={cn("flex items-start gap-1.5 transition-colors", ok && "text-success")}><Mark class={cn("mt-0.5 h-3.5 w-3.5 shrink-0", !ok && "text-muted-foreground/60")} aria-hidden="true" /><span>{rule.label}{#if ok}<span class="sr-only"> (done)</span>{/if}</span></li>
      {/each}
    </ul>
  {/snippet}
</FormField>

<FormField id="{id}-confirm" label={confirmLabel} error={same === null ? errors.confirm : undefined}>
  {#snippet children(f)}
    <Input id="{id}-confirm" {type} autocomplete="new-password" bind:value={confirm} {disabled} aria-invalid={f.invalid ?? (same === false ? true : undefined)} aria-describedby={cn(f.describedBy, `${id}-same`)} />
    <p id="{id}-same" class={cn("text-body-sm empty:hidden", same ? "text-success" : "text-destructive")} aria-live="polite">{same === true ? "Passwords match" : same === false ? "Passwords do not match" : ""}</p>
  {/snippet}
</FormField>
