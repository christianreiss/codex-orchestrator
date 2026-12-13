<script lang="ts">
  /**
   * Change one gateway key's name and routing in place (`PATCH …/keys/{id}`):
   * who answers it and the engine of its subscription leg, each either pinned
   * or following the API default. Explicit save; a draft asks before it is
   * discarded (INT-3) and a refusal stays in the dialog (INT-5).
   */
  import { untrack } from "svelte";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Label } from "#lib/components/ui/label/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import DraftGuard from "#lib/components/page/DraftGuard.svelte";
  import { ApiError } from "#lib/api/client.ts";
  import { keysApi, keyQueryKeys } from "#lib/api/keys.ts";
  import { apiSurfacesQueryKey } from "#lib/api/settings.ts";
  import { providerKeysQuery } from "#lib/api/provider-keys.ts";
  import type { AdminApiKey, ApiBackendEngine, ApiKeyEngine, ApiSurfaceRow, UpdateApiKeyPayload } from "#lib/api/types.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { BACKEND_LABEL } from "./connection";
  import {
    ANSWER_LABEL, ANSWER_OPTIONS, answerOf, effectiveRoute, isAnswer, keyApiLabel, menuProviderKeys, routeOf, routingErrorText, usesProvider, usesSubscription,
    type Answer, type RoutingError,
  } from "./gateway-model";

  type KeyRow = AdminApiKey & { format: ApiKeyEngine };
  type Props = {
    open: boolean;
    /** The key to edit. */
    record: KeyRow | null;
    /** Its API's row, for the defaults it follows. */
    surface: ApiSurfaceRow | undefined;
  };
  let { open = $bindable(false), record, surface }: Props = $props();

  const DEFAULT = "default";
  const qc = useQueryClient();
  const fleet = useFleetEngines();

  let name = $state("");
  let answer = $state<Answer | typeof DEFAULT>(DEFAULT);
  let engine = $state<ApiBackendEngine | typeof DEFAULT>(DEFAULT);
  // The provider key this key's own provider answer starts with: "any" or a key id.
  let pin = $state("any");
  let initial = $state("");
  let saving = $state(false);
  let nameError = $state<string | undefined>();
  let formError = $state<string | null>(null);

  const storedAnswer = (key: KeyRow | null): Answer | typeof DEFAULT => (key?.source ? answerOf(key.source, key.fallback) : DEFAULT);
  const apiAnswer = $derived(answerOf(surface?.source, surface?.fallback));
  const effective = $derived<Answer>(answer === DEFAULT ? apiAnswer : answer);
  const effectiveEngine = $derived<ApiBackendEngine | null>(engine === DEFAULT ? surface?.backend ?? null : engine);
  const provider = $derived(surface?.provider_label ?? "the provider");
  const snapshot = () => JSON.stringify([name, answer, engine, pin]);
  const storedPin = (key: KeyRow | null) => (key?.source === "upstream" && key.provider_key_id ? String(key.provider_key_id) : "any");
  const keysQuery = providerKeysQuery();
  // Subscribe now: read first inside the select's portaled content, the list never arrived there.
  $effect(() => {
    void keysQuery.data;
  });
  const pinKeys = $derived(keysQuery.data ? menuProviderKeys(keysQuery.data.keys, surface?.provider) : []);
  // Usable keys, plus the stored pin so the trigger keeps a matching item when it stopped being usable.
  const pinOptions = $derived([
    { value: "any", label: `Any ${provider} key (failover order)` },
    ...pinKeys
      .filter((key) => key.usable || String(key.id) === storedPin(record))
      .map((key) => ({ value: String(key.id), label: `${key.label} (${key.hint})${key.reason ? ` · ${key.reason}` : ""}` })),
  ]);
  // The pin travels with the key's own source; while it follows the API, the API's pin applies.
  const ownsPin = $derived(answer !== DEFAULT && usesProvider(answer));
  const dirty = $derived(open && !saving && snapshot() !== initial);
  // Moving onto a provider answer bills the provider account.
  const startsBilling = $derived(usesProvider(effective) && !(record && usesProvider(effectiveRoute(record, surface).answer)));

  const answerOptions = $derived([
    { value: DEFAULT, label: `API default (${ANSWER_LABEL[apiAnswer]})` },
    ...ANSWER_OPTIONS,
  ]);
  // Engines switched on fleet-wide, plus the key's own pin so the trigger keeps a matching item.
  const engineOptions = $derived([
    { value: DEFAULT, label: `API default (${surface ? BACKEND_LABEL[surface.backend] : "loading"})` },
    ...$fleet.enabled.map((value) => ({ value, label: BACKEND_LABEL[value] })),
    ...(record?.backend_engine && !$fleet.isEnabled(record.backend_engine)
      ? [{ value: record.backend_engine, label: `${BACKEND_LABEL[record.backend_engine]} (off)` }]
      : []),
  ]);

  const answerHint = $derived(
    effective === "upstream"
      ? `Forwarded unchanged to ${provider} with a stored provider key and billed to that account. The engine is not used.`
      : effective === "upstream-fallback"
        ? `Forwarded to ${provider} with a stored provider key; when no key can take a request, the subscription answers instead and spends subscription quota.`
        : answer === DEFAULT
          ? "Follows the API, also when it changes later."
          : "Always answered by a subscription engine, even when the API is answered by a provider API key.",
  );
  const engineHint = $derived(
    effective === "upstream"
      ? `Not used: this key is forwarded to ${provider}.`
      : effective === "upstream-fallback"
        ? "Used when the subscription answers."
        : engine === DEFAULT
          ? "Follows the API's default engine."
          : "Uses this engine for this key only.",
  );

  // Reset only when the dialog opens: a background refresh must not overwrite a draft (INT-3).
  $effect(() => {
    if (!open) return;
    untrack(() => {
      name = record?.name ?? "";
      answer = storedAnswer(record);
      engine = record?.backend_engine ?? DEFAULT;
      pin = storedPin(record);
      nameError = undefined;
      formError = null;
      saving = false;
      initial = snapshot();
    });
  });

  function setOpen(next: boolean): void {
    if (!next && (saving || (dirty && !window.confirm(`Discard the changes to ${record?.name ?? "this key"}?`)))) {
      open = true;
      return;
    }
    open = next;
  }

  /** Only what changed; a routing change sends source and fallback together. */
  function changes(key: KeyRow): UpdateApiKeyPayload {
    const patch: UpdateApiKeyPayload = {};
    if (name.trim() !== key.name) patch.name = name.trim();
    if (answer !== storedAnswer(key)) {
      if (answer === DEFAULT) Object.assign(patch, { source: null, fallback: null });
      else Object.assign(patch, routeOf(answer));
    }
    if (engine !== (key.backend_engine ?? DEFAULT)) patch.backend_engine = engine === DEFAULT ? null : engine;
    // Only a provider answer of the key's own carries a pin; any other source clears it on the server.
    if (ownsPin && (pin !== storedPin(key) || patch.source !== undefined)) patch.provider_key_id = pin === "any" ? null : Number(pin);
    return patch;
  }

  async function submit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (!record || saving) return;
    formError = null;
    nameError = !name.trim() ? "Name the key, for example the application that uses it." : name.trim().length > 255 ? "At most 255 characters." : undefined;
    if (nameError) return;
    const patch = changes(record);
    if (Object.keys(patch).length === 0) { open = false; return; }
    saving = true;
    try {
      const updated = await keysApi.update(record.format, record.id, patch);
      qc.setQueryData<AdminApiKey[]>(keyQueryKeys.list(record.format), (current) => current?.map((k) => (k.id === updated.id ? { ...k, ...updated } : k)));
      initial = snapshot();
      toast.success(`Saved routing for ${updated.name}`);
      saving = false;
      open = false;
    } catch (err) {
      saving = false;
      const error: RoutingError & object = err instanceof ApiError ? err : { message: err instanceof Error ? err.message : undefined };
      const text = routingErrorText(error, engine !== DEFAULT ? BACKEND_LABEL[engine] : "That engine");
      if (error.code === "invalid_request" && /^name\b/i.test(error.message ?? "")) nameError = text;
      else formError = text;
    } finally {
      void qc.invalidateQueries({ queryKey: keyQueryKeys.list(record.format) });
      void qc.invalidateQueries({ queryKey: apiSurfacesQueryKey });
    }
  }
</script>

<DraftGuard {dirty} />
<Dialog.Root bind:open={() => open, setOpen}>
  <Dialog.Content size="lg">
    <form onsubmit={submit} class="flex min-w-0 flex-col gap-4" novalidate>
      <Dialog.Header>
        <Dialog.Title>{record ? `Change routing of ${record.name}` : "Change routing"}</Dialog.Title>
        <Dialog.Description>
          {#if record}
            Gateway key <code class="font-mono">{record.key_prefix}</code> for the {keyApiLabel(record.format)} API. The key itself does not change.
          {/if}
        </Dialog.Description>
      </Dialog.Header>

      <fieldset disabled={saving} class="grid min-w-0 gap-4">
        <FormField id="key-routing-name" label="Name" required error={nameError}>
          {#snippet children(f)}
            <Input id="key-routing-name" bind:value={name} maxlength={255} autocomplete="off" aria-describedby={f.describedBy} aria-invalid={f.invalid} />
          {/snippet}
        </FormField>

        <div class="grid gap-1.5">
          <Label for="key-routing-answer">Answered by</Label>
          <SimpleSelect
            id="key-routing-answer"
            class="w-full"
            value={answer}
            options={answerOptions}
            disabled={saving}
            aria-describedby="key-routing-answer-hint"
            onValueChange={(value) => { answer = isAnswer(value) ? value : DEFAULT; }}
          />
          <p id="key-routing-answer-hint" class="text-body-sm text-muted-foreground">{answerHint}</p>
        </div>

        {#if usesProvider(effective)}
          <div class="grid gap-1.5">
            <Label for="key-routing-pin">Provider key</Label>
            <SimpleSelect
              id="key-routing-pin"
              class="w-full"
              value={ownsPin ? pin : "any"}
              options={pinOptions}
              disabled={saving || !ownsPin}
              aria-describedby="key-routing-pin-hint"
              onValueChange={(value) => { pin = value; }}
            />
            <p id="key-routing-pin-hint" class="text-body-sm text-muted-foreground">
              {ownsPin
                ? pin === "any"
                  ? `Any usable ${provider} key, in failover order.`
                  : `Tried first, also ahead of keys with monthly credit left; the other ${provider} keys take over when it fails.`
                : "Follows the API, including the key it tries first."}
            </p>
          </div>
        {/if}

        <div class="grid gap-1.5">
          <Label for="key-routing-engine">Engine</Label>
          <SimpleSelect
            id="key-routing-engine"
            class="w-full"
            value={engine}
            options={engineOptions}
            disabled={saving || !usesSubscription(effective)}
            aria-describedby="key-routing-engine-hint"
            onValueChange={(value) => { engine = value === DEFAULT ? DEFAULT : (value as ApiBackendEngine); }}
          />
          <p id="key-routing-engine-hint" class="text-body-sm text-muted-foreground">{engineHint}</p>
          {#if usesSubscription(effective) && effectiveEngine && !$fleet.isEnabled(effectiveEngine)}
            <p class="text-body-sm text-warning">{BACKEND_LABEL[effectiveEngine]} is switched off fleet-wide, so the subscription cannot answer this key.</p>
          {/if}
        </div>

        {#if startsBilling}
          <p role="status" class="text-body-sm text-warning">
            This key's requests will be billed to your {provider} account{effective === "upstream-fallback" ? "; a fallback spends subscription quota" : ""}.
            {#if (surface?.provider_keys?.usable ?? 0) === 0}
              No usable {provider} key is stored yet, so {effective === "upstream" ? "they fail until one is added" : "the subscription answers until one is added"}.
            {/if}
          </p>
        {/if}
      </fieldset>
      {#if formError}<p role="alert" class="text-body-sm text-destructive">{formError}</p>{/if}

      <Dialog.Footer>
        <Button type="button" variant="outline" disabled={saving} onclick={() => setOpen(false)}>Cancel</Button>
        <Button type="submit" disabled={saving || !dirty}>{saving ? "Saving…" : "Save routing"}</Button>
      </Dialog.Footer>
    </form>
  </Dialog.Content>
</Dialog.Root>
