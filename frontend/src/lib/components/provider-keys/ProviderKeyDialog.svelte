<script lang="ts">
  /**
   * One provider key: a new one, or a stored one with its state, its switch, its facts and what can be
   * changed. The key itself is write-only: never prefilled, never shown, and dropped from memory after a
   * confirmed save. A save that stored a new key or address is followed by a check with the provider; what
   * is saved is never sent again, so after that the one retry is "Check again".
   */
  import { untrack } from "svelte";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import ChoiceList from "#lib/components/access/ChoiceList.svelte";
  import SideSheet from "#lib/components/access/SideSheet.svelte";
  import { DraftGuard, LiveSteps, MoreOptions, StatusDot, Timestamp, type LiveStep } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Label } from "#lib/components/ui/label/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { ApiError } from "#lib/api/client.ts";
  import { providerKeysApi, providerKeysQueryKey } from "#lib/api/provider-keys.ts";
  import { apiSurfacesQueryKey } from "#lib/api/settings.ts";
  import type { ProviderId, ProviderKey, ProviderKeyProvider, ProviderKeysValue, UpdateProviderKeyPayload } from "#lib/api/types.ts";
  import { engineLabel } from "#lib/constants/engines.ts";
  import { askDiscard } from "#lib/utils/discard.svelte.ts";
  import KeyFacts from "./KeyFacts.svelte";
  import { errorField, formatCents, keyErrorText, parseDollars, validateKeyValue, type KeyError, type KeyField } from "./provider-key-model";

  type Props = {
    open: boolean;
    /** The providers a key can belong to (switched-on engines only). */
    providers: readonly ProviderKeyProvider[];
    /** The stored key, live; null adds a new one. */
    editing: ProviderKey | null;
    /** Every stored key: the facts say where this one stands among them. */
    keys: readonly ProviderKey[];
    defaultProvider?: ProviderId | null;
    canManage: boolean;
    checking: ReadonlySet<number>;
    busy: boolean;
    onCheck: (key: ProviderKey) => void;
    onToggle: (key: ProviderKey) => void;
    onDelete: (key: ProviderKey) => void;
  };
  let { open = $bindable(false), providers, editing, keys, defaultProvider = null, canManage, checking, busy: rowBusy, onCheck, onToggle, onDelete }: Props = $props();

  const qc = useQueryClient();
  let provider = $state<ProviderId>("openai");
  let label = $state("");
  let keyValue = $state("");
  let baseUrl = $state("");
  let creditAmount = $state("");
  let creditDay = $state("");
  let more = $state(false);
  let initial = $state("");
  /** The key as it was when the sheet opened: only what differs from it is sent. */
  let stored = $state.raw<ProviderKey | null>(null);
  let phase = $state<"form" | "saving" | "checking" | "done">("form");
  let errors = $state<Partial<Record<KeyField, string>>>({});
  let formError = $state<string | null>(null);
  /** The confirmed record after a save, and why its check could not run. */
  let saved = $state.raw<ProviderKey | null>(null);
  let checkFailure = $state<string | null>(null);

  const current = $derived(providers.find((entry) => entry.provider === (editing?.provider ?? provider)) ?? null);
  const providerName = $derived(current?.label ?? "the provider");
  const creditSupported = $derived(current?.credit_supported ?? false);
  const snapshot = () => JSON.stringify([provider, label, keyValue !== "", baseUrl, creditAmount, creditDay]);
  const dirty = $derived(open && phase === "form" && snapshot() !== initial);
  const busy = $derived(phase === "saving" || phase === "checking");

  // Reset only when the sheet opens: a background refresh of the list must not overwrite a draft (INT-3).
  $effect(() => {
    if (!open) return;
    untrack(() => {
      stored = editing;
      provider = editing?.provider ?? defaultProvider ?? providers[0]?.provider ?? "openai";
      label = editing?.label ?? "";
      keyValue = "";
      baseUrl = editing?.base_url ?? "";
      creditAmount = editing?.credit ? (editing.credit.amount_cents / 100).toString() : "";
      creditDay = editing?.credit ? String(editing.credit.reset_day) : "";
      more = false;
      errors = {};
      formError = null;
      saved = null;
      checkFailure = null;
      phase = "form";
      initial = snapshot();
    });
  });

  async function setOpen(next: boolean): Promise<void> {
    if (!next && (busy || (dirty && !(await askDiscard(stored ? `Discard the changes to ${stored.label}?` : "Discard the new key?"))))) return;
    open = next;
    if (!next) keyValue = "";
  }

  function remember(record: ProviderKey): void {
    saved = record;
    qc.setQueryData<ProviderKeysValue>(providerKeysQueryKey, (data) => {
      if (!data) return data;
      const exists = data.keys.some((key) => key.id === record.id);
      return { ...data, keys: exists ? data.keys.map((key) => (key.id === record.id ? record : key)) : [...data.keys, record] };
    });
  }
  function refresh(): void {
    void qc.invalidateQueries({ queryKey: providerKeysQueryKey });
    void qc.invalidateQueries({ queryKey: apiSurfacesQueryKey });
  }
  const asKeyError = (err: unknown): KeyError & object => (err instanceof ApiError ? err : { message: err instanceof Error ? err.message : undefined });
  const explain = (error: KeyError) => keyErrorText(error, providerName, current ? engineLabel(current.engine) : "Its engine");
  /** An error in a folded field opens the fold. */
  function show(next: Partial<Record<KeyField, string>>): void {
    errors = next;
    if (next.base_url || next.credit_cents || next.credit_reset_day) more = true;
  }

  async function check(record: ProviderKey): Promise<void> {
    phase = "checking";
    checkFailure = null;
    try {
      remember(await providerKeysApi.verify(record.id));
    } catch (err) {
      checkFailure = explain(asKeyError(err));
    } finally {
      phase = "done";
      refresh();
    }
  }

  function validate(): boolean {
    const next: Partial<Record<KeyField, string>> = {};
    if (!label.trim()) next.label = "Name the key, for example after the account it belongs to.";
    else if (label.trim().length > 255) next.label = "At most 255 characters.";
    if (!stored || keyValue !== "") {
      const keyError = validateKeyValue(keyValue);
      if (keyError) next.key = keyError;
    }
    const url = baseUrl.trim();
    if (url && !/^https?:\/\//i.test(url)) next.base_url = "Enter a full URL that starts with https://.";
    if (creditSupported && creditAmount.trim()) {
      const cents = parseDollars(creditAmount);
      if (cents === null || cents < 1) next.credit_cents = "Enter an amount in US dollars, for example 200.";
      const day = Number(creditDay.trim());
      if (!creditDay.trim()) next.credit_reset_day = "Enter the day it renews, as on your billing page.";
      else if (!Number.isInteger(day) || day < 1 || day > 31) next.credit_reset_day = "A day of the month from 1 to 31.";
    } else if (creditSupported && creditDay.trim() && !stored?.credit) {
      next.credit_cents = "Enter the amount too, or leave both empty.";
    }
    show(next);
    return Object.keys(next).length === 0;
  }

  async function submit(): Promise<void> {
    if (busy || phase === "done" || !current) return;
    formError = null;
    if (!validate()) return;
    phase = "saving";
    try {
      let record: ProviderKey;
      let checkAfterSave = true;
      if (stored) {
        // Only what changed: an empty PATCH is a 400, and an empty key field keeps the stored key.
        const patch: UpdateProviderKeyPayload = {};
        if (label.trim() !== stored.label) patch.label = label.trim();
        if (keyValue !== "") patch.key = keyValue.trim();
        if (baseUrl.trim() !== (stored.base_url ?? "")) patch.base_url = baseUrl.trim();
        if (creditSupported) {
          const cents = creditAmount.trim() ? parseDollars(creditAmount) : null;
          const day = cents === null ? null : Number(creditDay.trim());
          if (cents !== (stored.credit?.amount_cents ?? null)) patch.credit_cents = cents;
          if (cents !== null && day !== (stored.credit?.reset_day ?? null)) patch.credit_reset_day = day!;
        }
        checkAfterSave = patch.key !== undefined || patch.base_url !== undefined;
        record = await providerKeysApi.update(stored.id, patch);
      } else {
        record = await providerKeysApi.create({
          provider: current.provider,
          label: label.trim(),
          key: keyValue.trim(),
          ...(baseUrl.trim() ? { base_url: baseUrl.trim() } : {}),
          ...(creditSupported && creditAmount.trim() ? { credit_cents: parseDollars(creditAmount)!, credit_reset_day: Number(creditDay.trim()) } : {}),
        });
      }
      keyValue = "";
      initial = snapshot();
      remember(record);
      if (checkAfterSave) return void (await check(record));
      toast.success(`Saved ${record.label}`);
      refresh();
      open = false;
    } catch (err) {
      phase = "form";
      const error = asKeyError(err);
      const field = errorField(error);
      if (field) show({ [field]: explain(error) });
      else formError = explain(error);
      if (error.code === "provider_key_not_found") refresh();
    }
  }

  const accepted = $derived(saved?.verification_state === "valid" && !checkFailure);
  const steps = $derived<LiveStep[]>([
    { id: "saved", label: "Key stored", state: "done" },
    { id: "checked", label: phase === "checking" ? `Checking with ${providerName}` : accepted ? "Key works" : saved?.verification_state === "invalid" ? "Key rejected" : "Check failed", state: phase === "checking" ? "active" : accepted ? "done" : "failed" },
  ]);
  const outcome = $derived.by(() => {
    if (!saved || phase !== "done") return "";
    const reason = saved.verification_reason ? ` (${saved.verification_reason})` : "";
    if (checkFailure) return `The key is stored, but it could not be checked: ${checkFailure}`;
    if (accepted) return reason ? `${providerName} accepts the key with limited rights${reason}. What it may not do fails with ${providerName}'s own error.` : `${providerName} accepts the key.`;
    if (saved.verification_state === "invalid") return `${providerName} rejects the key${reason}. No request uses it until you replace it.`;
    return `The check did not get through${reason}. Requests may use the key already; check it again later.`;
  });

  /** A stored key's state, in the words a person would use. */
  const condition = $derived.by(() => {
    if (!editing) return null;
    const reason = editing.verification_reason ? `: ${editing.verification_reason}` : "";
    if (checking.has(editing.id)) return { dot: "waiting" as const, text: `Checking with ${providerName}…` };
    if (editing.verification_state === "valid") return { dot: "on" as const, text: `${providerName} accepts this key${reason}` };
    if (editing.verification_state === "invalid") return { dot: "failed" as const, text: `${providerName} rejects this key${reason}` };
    return editing.verification_state === "error" ? { dot: "attention" as const, text: `The last check failed${reason}` } : { dot: "off" as const, text: "Not checked yet" };
  });
  const setUp = $derived([creditSupported && creditAmount.trim() ? `${formatCents(parseDollars(creditAmount) ?? 0)} a month` : "", baseUrl.trim() ? "own address" : ""].filter(Boolean).join(", "));
</script>

<DraftGuard {dirty} />
<SideSheet {open} onOpenChange={setOpen} title={stored ? (editing?.label ?? stored.label) : "Add provider key"} about={stored ? about : undefined} description="It stays on this server and is never shown again." onsubmit={canManage ? () => void submit() : undefined} footer={canManage ? buttons : undefined}>
  {#if phase === "checking" || phase === "done"}
    <p class="text-body"><span class="font-medium">{saved?.label}</span> <code class="font-mono text-caption text-muted-foreground">{saved?.key_hint}</code></p>
    <LiveSteps {steps} label="Saving and checking the key" announce={false} />
    <p role="status" class="rounded-lg bg-muted px-4 py-3 text-body-sm empty:hidden">{outcome}</p>
  {:else}
    {#if editing && condition}
      <div class="flex min-h-11 items-center gap-3 rounded-lg bg-muted py-2 pl-4 pr-2">
        <StatusDot state={condition.dot} />
        <p class="min-w-0 flex-1 text-body-sm">{condition.text}{#if editing.verification_checked_at}<span class="block text-muted-foreground">Checked <Timestamp value={editing.verification_checked_at} /></span>{/if}</p>
        {#if canManage}<Button variant="ghost" size="sm" disabled={checking.has(editing.id)} onclick={() => editing && onCheck(editing)}>Check now</Button>{/if}
      </div>
    {/if}
    {#if canManage}
      {#if !stored && providers.length > 1}
        <div class="grid gap-1.5">
          <p class="text-body font-medium" aria-hidden="true">Provider</p>
          <ChoiceList label="Provider" columns={2} choices={providers.map((entry) => ({ value: entry.provider, label: entry.label, engine: entry.engine, description: entry.base_path ? `For ${entry.base_path}` : undefined }))} value={provider} onChange={(next) => (provider = next)} disabled={busy} />
        </div>
      {/if}
      <FormField id="provider-key-label" label="Name" error={errors.label}>
        {#snippet children(f)}<Input id="provider-key-label" bind:value={label} maxlength={255} placeholder="Company account" autocomplete="off" disabled={busy} aria-describedby={f.describedBy} aria-invalid={f.invalid} />{/snippet}
      </FormField>
      <FormField id="provider-key-value" label={stored ? "New API key" : "API key"} error={errors.key} hint={stored ? "Leave empty to keep the stored key." : `From your ${providerName} account.`}>
        {#snippet children(f)}<Input id="provider-key-value" type="password" autocomplete="new-password" spellcheck={false} autocapitalize="off" class="font-mono" bind:value={keyValue} disabled={busy} aria-describedby={f.describedBy} aria-invalid={f.invalid} />{/snippet}
      </FormField>
      {#if editing}
        <div class="flex min-h-9 items-center justify-between gap-4">
          <Label for="provider-key-active">Requests may use this key</Label>
          <Switch id="provider-key-active" bind:checked={() => editing?.state === "active", () => editing && onToggle(editing)} disabled={rowBusy} />
        </div>
      {/if}
      <MoreOptions label={creditSupported ? "Monthly credit and address" : "Address"} summary={setUp} bind:open={more}>
        {#if creditSupported}
          <div class="grid grid-cols-[minmax(0,1fr)_7.5rem] items-start gap-4">
            <FormField id="provider-key-credit" label="Monthly credit" error={errors.credit_cents} hint={stored?.credit ? "In US dollars. Empty removes it." : "In US dollars, if your plan includes one."}>
              {#snippet children(f)}<Input id="provider-key-credit" inputmode="decimal" autocomplete="off" placeholder="200" bind:value={creditAmount} disabled={busy} aria-describedby={f.describedBy} aria-invalid={f.invalid} />{/snippet}
            </FormField>
            <FormField id="provider-key-credit-day" label="Renews on day" error={errors.credit_reset_day}>
              {#snippet children(f)}<Input id="provider-key-credit-day" inputmode="numeric" placeholder="1" autocomplete="off" disabled={busy || !creditAmount.trim()} bind:value={creditDay} aria-describedby={f.describedBy} aria-invalid={f.invalid} />{/snippet}
            </FormField>
          </div>
        {/if}
        <FormField id="provider-key-base-url" label="Address" error={errors.base_url} hint={`Leave empty for ${providerName} itself. Public https addresses only.`}>
          {#snippet children(f)}<Input id="provider-key-base-url" type="url" inputmode="url" autocomplete="off" spellcheck={false} class="font-mono" placeholder={current?.default_base_url ?? "https://"} bind:value={baseUrl} disabled={busy} aria-describedby={f.describedBy} aria-invalid={f.invalid} />{/snippet}
        </FormField>
      </MoreOptions>
    {/if}
    {#if editing && current}<KeyFacts key={editing} provider={current} keys={keys.filter((entry) => entry.provider === editing?.provider)} />{/if}
    {#if formError}<p role="alert" class="rounded-lg bg-destructive-muted px-4 py-3 text-body-sm text-destructive-muted-foreground">{formError}</p>{/if}
  {/if}
</SideSheet>

{#snippet about()}{providerName} · <code class="font-mono text-caption">{editing?.key_hint ?? stored?.key_hint}</code>{/snippet}
{#snippet buttons()}
  {#if phase === "checking" || phase === "done"}
    {#if saved && phase === "done" && !accepted}<Button variant="outline" onclick={() => saved && void check(saved)}>Check again</Button>{/if}
    <Button disabled={busy} onclick={() => setOpen(false)}>{phase === "checking" ? "Checking…" : "Done"}</Button>
  {:else}
    {#if editing}<Button variant="ghost" class="-ml-3 mr-auto hover:text-destructive" disabled={busy || rowBusy} onclick={() => editing && onDelete(editing)}><Trash2 class="h-4 w-4" aria-hidden="true" />Delete key</Button>{/if}
    <Button variant="outline" disabled={busy} onclick={() => setOpen(false)}>Cancel</Button>
    <Button type="submit" disabled={busy || (stored !== null && !dirty)}>{phase === "saving" ? "Saving…" : stored ? "Save changes" : "Add key"}</Button>
  {/if}
{/snippet}
