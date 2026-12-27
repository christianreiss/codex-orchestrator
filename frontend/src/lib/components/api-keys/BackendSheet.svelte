<script lang="ts">
  /**
   * One app key (its name, who answers it, whether apps may use it) or who answers one API. A draft asks
   * before it is discarded, a refusal stays here, and a save that starts a bill says so on its button.
   */
  import { untrack } from "svelte";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import SideSheet from "#lib/components/access/SideSheet.svelte";
  import { DraftGuard, Fact, Facts, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Label } from "#lib/components/ui/label/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { ApiError, api } from "#lib/api/client.ts";
  import { isActive, keysApi, keyQueryKeys } from "#lib/api/keys.ts";
  import { apiSurfacesQueryKey } from "#lib/api/settings.ts";
  import { providerKeysApi, providerKeysQuery, providerKeysQueryKey } from "#lib/api/provider-keys.ts";
  import type { AdminApiKey, ApiKeyEngine, ApiSurfaceRow } from "#lib/api/types.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { missingCapabilityReason } from "#lib/auth/capabilities.ts";
  import { keyErrorText } from "#lib/components/provider-keys/provider-key-model.ts";
  import { askDiscard } from "#lib/utils/discard.svelte.ts";
  import BackendPicker from "./BackendPicker.svelte";
  import { BACKEND_LABEL, summaryContext } from "./connection";
  import {
    FOLLOW_API, answerOf, backendSummary, draftRoute, effectiveRoute, keyApiLabel, keyDraft, keyDraftPatch, providerEngine, routingErrorText, sameDraft, startsBilling,
    summaryPhrase, surfaceDraft, surfaceDraftSteps, usesProvider, type BackendDraft,
  } from "./gateway-model";

  type KeyRow = AdminApiKey & { format: ApiKeyEngine };
  type Props = {
    open: boolean;
    /** The app key to edit; null edits the API itself. */
    record?: KeyRow | null;
    /** The API: the key's, or the one edited. */
    surface: ApiSurfaceRow | undefined;
    /** Opens with this backend chosen but not saved ("Answer with Claude…"). */
    initialDraft?: BackendDraft | null;
    onRevoke?: (record: KeyRow) => void;
  };
  let { open = $bindable(false), record = null, surface, initialDraft = null, onRevoke }: Props = $props();

  const qc = useQueryClient();
  const fleet = useFleetEngines();
  const keysQuery = providerKeysQuery();

  let name = $state("");
  let draft = $state.raw<BackendDraft>(FOLLOW_API);
  let active = $state(true);
  let stored = $state.raw<{ name: string; draft: BackendDraft; active: boolean }>({ name: "", draft: FOLLOW_API, active: true });
  let saving = $state(false);
  let nameError = $state<string | undefined>();
  let formError = $state<string | null>(null);

  // Reset only when the sheet opens: a background refresh must not overwrite a draft (INT-3).
  $effect(() => {
    if (!open) return;
    untrack(() => {
      name = record?.name ?? "";
      active = record ? isActive(record) : true;
      stored = { name, active, draft: record ? keyDraft(record, surface) : surface ? surfaceDraft(surface) : FOLLOW_API };
      draft = initialDraft ?? stored.draft;
      nameError = undefined;
      formError = null;
      saving = false;
    });
  });

  const target = $derived(record ? record.name : surface?.base_path ?? "the API");
  const expired = $derived(Boolean(record?.expires_at) && Date.parse(record!.expires_at!) < Date.now());
  const provider = $derived(surface?.provider_label ?? "the provider");
  const backendChanged = $derived(!sameDraft(draft, stored.draft));
  const nameChanged = $derived(Boolean(record) && name.trim() !== stored.name);
  const activeChanged = $derived(Boolean(record) && !expired && active !== stored.active);
  const dirty = $derived(open && !saving && (backendChanged || nameChanged || activeChanged));

  const currentAnswer = $derived(record ? effectiveRoute(record, surface).answer : answerOf(surface?.source, surface?.fallback));
  const route = $derived(draftRoute(draft, surface));
  const summary = $derived(backendSummary(route, surface, summaryContext($fleet.isEnabled, keysQuery.data?.keys)));
  const bills = $derived(backendChanged && startsBilling(currentAnswer, route.answer));
  const outcome = $derived.by(() => {
    const who = `Requests to ${surface?.base_path ?? "the API"} ${record ? "with this key" : "from app keys without their own choice"}`;
    const engine = route.backend ? BACKEND_LABEL[route.backend] : "the API's engine";
    if (!usesProvider(route.answer)) return `${who} are answered by a ${engine} subscription.`;
    if (route.answer === "credit-drain") return `${who} go unchanged to ${provider} while its keys have monthly credit left. Then a ${engine} subscription answers and spends its quota, until a credit renews.`;
    return `${who} go unchanged to ${provider} and are billed to that account.${route.answer === "upstream-fallback" ? ` If no key can answer, a ${engine} subscription answers instead and spends its quota.` : ""}`;
  });

  // A key is `keys.manage` as a whole; an API splits: its engine is `settings.manage`, its source `keys.manage`.
  const engineReason = $derived(record || $authStore.can("settings.manage") ? null : missingCapabilityReason("settings.manage"));
  const sourceReason = $derived(record || $authStore.can("keys.manage") ? null : missingCapabilityReason("keys.manage"));

  async function setOpen(next: boolean): Promise<void> {
    if (!next && (saving || (dirty && !(await askDiscard(`Discard the changes to ${target}?`))))) return;
    open = next;
  }

  function errorText(err: unknown): string {
    const error = err instanceof ApiError ? err : { message: err instanceof Error ? err.message : undefined, code: undefined };
    if (error.code === "provider_key_missing" && surface) return keyErrorText(error, provider, BACKEND_LABEL[providerEngine(surface)]);
    const off = draft.mode === "provider" && !draft.fallback && surface ? providerEngine(surface) : route.backend;
    return routingErrorText(error, off ? BACKEND_LABEL[off] : "That engine");
  }

  async function submit(): Promise<void> {
    if (saving || !surface) return;
    formError = null;
    nameError = !record ? undefined : !name.trim() ? "Name the key, for example the application that uses it." : name.trim().length > 255 ? "At most 255 characters." : undefined;
    if (nameError) return;
    if (!dirty) { open = false; return; }
    saving = true;
    const saved = backendChanged ? `${record ? name.trim() : target} is now answered by ${summaryPhrase(summary)}` : `Saved ${name.trim()}`;
    try {
      if (record) {
        const { format, id } = record;
        const store = (change: Partial<AdminApiKey>) => qc.setQueryData<AdminApiKey[]>(keyQueryKeys.list(format), (current) => current?.map((key) => (key.id === id ? { ...key, ...change } : key)));
        if (nameChanged || backendChanged) {
          store(await keysApi.update(format, id, { ...(nameChanged ? { name: name.trim() } : {}), ...(backendChanged ? keyDraftPatch(draft) : {}) }));
          // Stored: not sent again when the switch below is refused.
          stored = { ...stored, name: name.trim(), draft };
        }
        if (activeChanged) {
          await keysApi.toggle(format, id, active);
          store({ is_active: active ? 1 : 0 });
        }
      } else {
        for (const step of surfaceDraftSteps(draft, surface)) {
          if (step.kind === "backend") await api.post<ApiSurfaceRow>(`/admin/api/surfaces/${surface.surface}`, { backend: step.backend });
          else await providerKeysApi.setSurfaceSource(surface.surface, step.source, step.fallback, step.providerKeyId);
        }
      }
      toast.success(saved);
      saving = false;
      open = false;
    } catch (err) {
      saving = false;
      if (err instanceof ApiError && err.code === "invalid_request" && /^name\b/i.test(err.message)) nameError = errorText(err);
      else formError = errorText(err);
    } finally {
      if (record) void qc.invalidateQueries({ queryKey: keyQueryKeys.list(record.format) });
      else void qc.invalidateQueries({ queryKey: providerKeysQueryKey });
      void qc.invalidateQueries({ queryKey: apiSurfacesQueryKey });
    }
  }
</script>

<DraftGuard {dirty} />
<SideSheet {open} onOpenChange={setOpen} title={record ? record.name : `Who answers ${target}?`} about={record ? about : undefined} description="For every app key without its own choice." onsubmit={() => void submit()}>
  {#if record}
    <FormField id="backend-key-name" label="Name" error={nameError}>
      {#snippet children(f)}<Input id="backend-key-name" bind:value={name} maxlength={255} autocomplete="off" disabled={saving} aria-describedby={f.describedBy} aria-invalid={f.invalid} />{/snippet}
    </FormField>
  {/if}
  <div class="grid gap-1.5">
    {#if record}<p class="text-body font-medium" aria-hidden="true">Who answers</p>{/if}
    <BackendPicker id="backend-edit" {draft} stored={stored.draft} {surface} allowFollow={Boolean(record)} disabled={saving} {engineReason} {sourceReason} onChange={(next) => { draft = next; formError = null; }} />
  </div>
  <div role="status" class="space-y-1 rounded-lg bg-muted px-4 py-3 text-body-sm empty:hidden">{#if backendChanged}<p>{outcome}</p>{/if}{#if summary.warning}<p class="text-warning">{summary.warning}</p>{/if}</div>
  {#if record}
    <div class="flex min-h-9 items-center justify-between gap-4">
      <Label for="backend-key-active">Apps can use this key</Label>
      <Switch id="backend-key-active" bind:checked={() => active && !expired, (next) => { active = next; formError = null; }} disabled={expired || saving} />
    </div>
    <Facts class="border-t">
      <Fact label="Last used">{#if record.last_used_at}<Timestamp value={record.last_used_at} />{:else}Never{/if}</Fact>
      <Fact label="Requests" value={record.use_count.toLocaleString("en-US")} />
      <Fact label={expired ? "Expired" : "Expires"}>{#if record.expires_at}<Timestamp value={record.expires_at} />{:else}Never{/if}</Fact>
    </Facts>
  {/if}
  {#if formError}<p role="alert" class="rounded-lg bg-destructive-muted px-4 py-3 text-body-sm text-destructive-muted-foreground">{formError}</p>{/if}

  {#snippet footer()}
    {#if record && onRevoke}<Button variant="ghost" class="-ml-3 mr-auto hover:text-destructive" disabled={saving} onclick={() => onRevoke(record)}><Trash2 class="h-4 w-4" aria-hidden="true" />Revoke key</Button>{/if}
    <Button variant="outline" disabled={saving} onclick={() => setOpen(false)}>Cancel</Button>
    <Button type="submit" disabled={saving || !dirty || !surface}>{saving ? "Saving…" : bills ? `Save and bill ${provider}` : "Save changes"}</Button>
  {/snippet}
</SideSheet>

{#snippet about()}{#if record}{keyApiLabel(record.format)} API <span class="font-mono text-caption">{surface?.base_path}</span> · <span class="font-mono text-caption">{record.key_prefix}…</span>{/if}{/snippet}
