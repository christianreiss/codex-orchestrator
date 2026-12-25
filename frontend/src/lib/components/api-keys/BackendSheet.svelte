<script lang="ts">
  /**
   * Edit who answers one gateway key (with its name) or one API. Explicit save:
   * a draft asks before it is discarded (INT-3), a refusal stays here (INT-5),
   * and a save that starts billing a provider account says so on its button.
   */
  import { untrack } from "svelte";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import DraftGuard from "#lib/components/page/DraftGuard.svelte";
  import { ApiError, api } from "#lib/api/client.ts";
  import { keysApi, keyQueryKeys } from "#lib/api/keys.ts";
  import { apiSurfacesQueryKey } from "#lib/api/settings.ts";
  import { providerKeysApi, providerKeysQuery, providerKeysQueryKey } from "#lib/api/provider-keys.ts";
  import type { AdminApiKey, ApiKeyEngine, ApiSurfaceRow } from "#lib/api/types.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { missingCapabilityReason } from "#lib/auth/capabilities.ts";
  import { keyErrorText } from "#lib/components/provider-keys/provider-key-model.ts";
  import BackendPicker from "./BackendPicker.svelte";
  import { BACKEND_LABEL, FORMAT_LABEL, summaryContext } from "./connection";
  import {
    FOLLOW_API, answerOf, backendSummary, draftRoute, effectiveRoute, keyDraft, keyDraftPatch, providerEngine, routingErrorText, sameDraft, startsBilling,
    summaryPhrase, surfaceDraft, surfaceDraftSteps, usesProvider, type BackendDraft,
  } from "./gateway-model";

  type KeyRow = AdminApiKey & { format: ApiKeyEngine };
  type Props = {
    open: boolean;
    /** The gateway key to edit; null edits the API itself. */
    record?: KeyRow | null;
    /** The API: the key's, or the one edited. */
    surface: ApiSurfaceRow | undefined;
    /** Opens with this backend chosen but not saved ("Answer with Claude…"). */
    initialDraft?: BackendDraft | null;
  };
  let { open = $bindable(false), record = null, surface, initialDraft = null }: Props = $props();

  const qc = useQueryClient();
  const fleet = useFleetEngines();
  const keysQuery = providerKeysQuery();

  let name = $state("");
  let draft = $state.raw<BackendDraft>(FOLLOW_API);
  let stored = $state.raw<{ name: string; draft: BackendDraft }>({ name: "", draft: FOLLOW_API });
  let saving = $state(false);
  let nameError = $state<string | undefined>();
  let formError = $state<string | null>(null);

  // Reset only when the sheet opens: a background refresh must not overwrite a draft (INT-3).
  $effect(() => {
    if (!open) return;
    untrack(() => {
      name = record?.name ?? "";
      stored = { name, draft: record ? keyDraft(record, surface) : surface ? surfaceDraft(surface) : FOLLOW_API };
      draft = initialDraft ?? stored.draft;
      nameError = undefined;
      formError = null;
      saving = false;
    });
  });

  const target = $derived(record ? record.name : surface?.base_path ?? "the API");
  const provider = $derived(surface?.provider_label ?? "the provider");
  const backendChanged = $derived(!sameDraft(draft, stored.draft));
  const nameChanged = $derived(Boolean(record) && name.trim() !== stored.name);
  const dirty = $derived(open && !saving && (backendChanged || nameChanged));

  const currentAnswer = $derived(record ? effectiveRoute(record, surface).answer : answerOf(surface?.source, surface?.fallback));
  const route = $derived(draftRoute(draft, surface));
  const summary = $derived(backendSummary(route, surface, summaryContext($fleet.isEnabled, keysQuery.data?.keys)));
  const bills = $derived(backendChanged && startsBilling(currentAnswer, route.answer));
  const outcome = $derived.by(() => {
    const who = record ? `Requests to ${surface?.base_path ?? "the API"} with this key` : `Requests to ${surface?.base_path ?? "the API"} from keys that follow the API`;
    const engine = route.backend ? BACKEND_LABEL[route.backend] : "the API's engine";
    if (!usesProvider(route.answer)) return `${who} are answered by a ${engine} subscription.`;
    if (route.answer === "credit-drain") return `${who} go unchanged to ${provider} while its keys have monthly credit left. Then a ${engine} subscription answers and spends its quota, until a credit renews.`;
    return `${who} go unchanged to ${provider} and are billed to that account.${route.answer === "upstream-fallback" ? ` If no key can answer, a ${engine} subscription answers instead and spends its quota.` : ""}`;
  });

  // A key is `keys.manage` as a whole; an API splits: its engine is `settings.manage`, its source `keys.manage`.
  const engineReason = $derived(record || $authStore.can("settings.manage") ? null : missingCapabilityReason("settings.manage"));
  const sourceReason = $derived(record || $authStore.can("keys.manage") ? null : missingCapabilityReason("keys.manage"));

  function setOpen(next: boolean): void {
    if (!next && (saving || (dirty && !window.confirm(`Discard the changes to ${target}?`)))) {
      open = true;
      return;
    }
    open = next;
  }

  function errorText(err: unknown): string {
    const error = err instanceof ApiError ? err : { message: err instanceof Error ? err.message : undefined, code: undefined };
    if (error.code === "provider_key_missing" && surface) return keyErrorText(error, provider, BACKEND_LABEL[providerEngine(surface)]);
    const off = draft.mode === "provider" && !draft.fallback && surface ? providerEngine(surface) : route.backend;
    return routingErrorText(error, off ? BACKEND_LABEL[off] : "That engine");
  }

  async function submit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (saving || !surface) return;
    formError = null;
    nameError = !record ? undefined : !name.trim() ? "Name the key, for example the application that uses it." : name.trim().length > 255 ? "At most 255 characters." : undefined;
    if (nameError) return;
    if (!dirty) { open = false; return; }
    saving = true;
    try {
      if (record) {
        const updated = await keysApi.update(record.format, record.id, { ...(nameChanged ? { name: name.trim() } : {}), ...(backendChanged ? keyDraftPatch(draft) : {}) });
        qc.setQueryData<AdminApiKey[]>(keyQueryKeys.list(record.format), (current) => current?.map((k) => (k.id === updated.id ? { ...k, ...updated } : k)));
      } else {
        for (const step of surfaceDraftSteps(draft, surface)) {
          if (step.kind === "backend") await api.post<ApiSurfaceRow>(`/admin/api/surfaces/${surface.surface}`, { backend: step.backend });
          else await providerKeysApi.setSurfaceSource(surface.surface, step.source, step.fallback, step.providerKeyId);
        }
      }
      toast.success(backendChanged ? `${record ? name.trim() : target} is now answered by ${summaryPhrase(summary)}` : `Saved ${name.trim()}`);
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
<Sheet.Root bind:open={() => open, setOpen}>
  <Sheet.Content side="right" class="w-full scroll-pb-24 sm:max-w-md">
    <form onsubmit={submit} class="flex min-h-full min-w-0 flex-col gap-5" novalidate>
      <Sheet.Header>
        <Sheet.Title class="pr-8 [overflow-wrap:anywhere]">{record ? `Edit ${record.name}` : `Who answers ${target}?`}</Sheet.Title>
        <Sheet.Description>
          {#if record}Gateway key <code class="font-mono">{record.key_prefix}</code>. The key itself does not change.
          {:else}Applies to every gateway key that follows this API. Keys with their own choice keep it.{/if}
        </Sheet.Description>
      </Sheet.Header>

      <fieldset disabled={saving} class="grid min-w-0 gap-5">
        {#if record}
          <FormField id="backend-key-name" label="Name" required error={nameError}>
            {#snippet children(f)}
              <Input id="backend-key-name" bind:value={name} maxlength={255} autocomplete="off" aria-describedby={f.describedBy} aria-invalid={f.invalid} />
            {/snippet}
          </FormField>
          <div class="grid gap-1">
            <h3 class="text-body-sm font-medium">API</h3>
            <p class="text-body-sm">{FORMAT_LABEL[record.format]} <code class="font-mono text-caption text-muted-foreground">{surface?.base_path}</code></p>
            <p class="text-caption text-muted-foreground">Fixed for this key. For another API, create a new key.</p>
          </div>
        {/if}
        <div class="grid gap-2">
          <h3 class="text-body-sm font-medium">Who answers</h3>
          <BackendPicker id="backend-edit" {draft} stored={stored.draft} {surface} allowFollow={Boolean(record)} disabled={saving} {engineReason} {sourceReason} onChange={(next) => { draft = next; formError = null; }} />
        </div>
      </fieldset>

      <div role="status" class="grid gap-1 text-body-sm">
        <p>{outcome}</p>
        {#if summary.warning}<p class="text-warning">{summary.warning}</p>{/if}
      </div>
      {#if formError}<p role="alert" class="text-body-sm text-destructive">{formError}</p>{/if}

      <Sheet.Footer class="sticky -bottom-6 -mx-6 -mb-6 mt-auto gap-2 border-t bg-background px-6 py-4 sm:space-x-0">
        <Button type="button" variant="outline" disabled={saving} onclick={() => setOpen(false)}>Cancel</Button>
        <Button type="submit" disabled={saving || !dirty || !surface}>{saving ? "Saving…" : bills ? `Save and bill ${provider}` : "Save changes"}</Button>
      </Sheet.Footer>
    </form>
  </Sheet.Content>
</Sheet.Root>
