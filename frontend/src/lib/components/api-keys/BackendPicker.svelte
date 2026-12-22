<script lang="ts">
  /**
   * The one control that chooses a backend, for a gateway key, a new key and an
   * API: follow the API, a subscription engine, or the provider's API keys. It
   * edits a draft; the surrounding form saves it.
   */
  import { ChoiceCard } from "#lib/components/ui/choice-card/index.ts";
  import { Checkbox } from "#lib/components/ui/checkbox/index.ts";
  import { Label } from "#lib/components/ui/label/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { providerKeysQuery } from "#lib/api/provider-keys.ts";
  import type { ApiBackendEngine, ApiSurfaceRow } from "#lib/api/types.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { missingCapabilityReason } from "#lib/auth/capabilities.ts";
  import { BACKEND_LABEL, summaryContext } from "./connection";
  import { FOLLOW_API, backendSummary, draftRoute, menuProviderKeys, providerEngine, summaryPhrase, type BackendDraft } from "./gateway-model";

  type Props = {
    id: string;
    draft: BackendDraft;
    surface: ApiSurfaceRow | undefined;
    /** A key may follow its API; an API follows nothing. */
    allowFollow?: boolean;
    disabled?: boolean;
    /** Why the engine cannot be changed (an API without `settings.manage`). */
    engineReason?: string | null;
    /** Why the choice between subscription and provider key cannot be changed (an API without `keys.manage`). */
    sourceReason?: string | null;
    onChange: (draft: BackendDraft) => void;
  };
  let { id, draft, surface, allowFollow = false, disabled = false, engineReason = null, sourceReason = null, onChange }: Props = $props();

  const fleet = useFleetEngines();
  const keysQuery = providerKeysQuery();
  // Subscribe now: read first inside the select's portaled content, the list never arrived there.
  $effect(() => {
    void keysQuery.data;
  });
  const canReadKeys = $derived($authStore.can("auth.read_metadata"));
  const provider = $derived(surface?.provider_label ?? "Provider");

  const words = (route: BackendDraft) => summaryPhrase(backendSummary(draftRoute(route, surface), surface, summaryContext($fleet.isEnabled, keysQuery.data?.keys)));

  const providerReason = $derived.by(() => {
    if (sourceReason) return sourceReason;
    if (!surface) return "Loading the API.";
    const gate = providerEngine(surface);
    if (!$fleet.isEnabled(gate)) return `${BACKEND_LABEL[gate]} is switched off fleet-wide, which also stops the ${provider} key path.`;
    if ((surface.provider_keys?.usable ?? 0) === 0) return `No usable ${provider} key is stored yet.`;
    return null;
  });

  /** The engine of the subscription leg: the draft's, else the API's. */
  const engine = $derived<ApiBackendEngine | null>(draft.engine ?? surface?.backend ?? null);
  // Engines switched on fleet-wide, plus the chosen one so the choice stays visible when it is off.
  const engines = $derived((Object.keys(BACKEND_LABEL) as ApiBackendEngine[]).filter((value) => $fleet.isEnabled(value) || value === engine));
  const usesEngine = $derived(draft.mode === "subscription" || (draft.mode === "provider" && draft.fallback === "emulated"));

  /** The engine a move onto the subscription starts with: the current one while it is on, else the first that is. */
  const startEngine = () => (engine && (engineReason || $fleet.isEnabled(engine)) ? engine : $fleet.enabled[0] ?? engine);

  const keyOptions = $derived([
    { value: "any", label: `Any ${provider} key, in failover order` },
    ...(keysQuery.data ? menuProviderKeys(keysQuery.data.keys, surface?.provider) : []).map((key) => ({
      value: String(key.id), label: `${key.label} (${key.hint})${key.reason ? ` · ${key.reason}` : ""}`, disabled: !key.usable && key.id !== draft.keyId,
    })),
  ]);
  const keysReason = $derived(!canReadKeys ? missingCapabilityReason("auth.read_metadata") : keysQuery.isError ? "The provider keys could not be read." : null);
</script>

<div class="grid min-w-0 gap-3">
  <div role="radiogroup" aria-label="Backend" class="grid gap-2">
    {#if allowFollow}
      <ChoiceCard
        size="sm"
        title="Follow the API"
        description={surface ? `Now ${words(FOLLOW_API)}. Changes with the API.` : "Uses whatever answers the API."}
        checked={draft.mode === "follow"}
        {disabled}
        onSelect={() => onChange(FOLLOW_API)}
      />
    {/if}
    <ChoiceCard
      size="sm"
      title="Subscription"
      description={draft.mode === "provider" && sourceReason ? sourceReason : "One of the fleet's engines answers and spends its subscription quota."}
      checked={draft.mode === "subscription"}
      disabled={disabled || (draft.mode === "provider" && Boolean(sourceReason))}
      onSelect={() => { if (draft.mode !== "subscription") onChange({ mode: "subscription", engine: startEngine(), keyId: null, fallback: null }); }}
    />
    <ChoiceCard
      size="sm"
      title={`${provider} API key`}
      description={draft.mode !== "provider" && providerReason ? providerReason : `Forwarded unchanged to ${provider} and billed to that account.`}
      checked={draft.mode === "provider"}
      disabled={disabled || (draft.mode !== "provider" && Boolean(providerReason))}
      onSelect={() => { if (draft.mode !== "provider") onChange({ mode: "provider", engine: draft.engine, keyId: null, fallback: null }); }}
    />
  </div>

  {#if draft.mode === "provider"}
    <div class="grid gap-3 rounded-md border bg-muted/30 p-3">
      <div class="grid gap-1.5">
        <Label for={`${id}-key`}>Provider key</Label>
        <SimpleSelect
          id={`${id}-key`}
          class="w-full"
          value={draft.keyId === null ? "any" : String(draft.keyId)}
          options={keyOptions}
          placeholder="A stored key"
          disabled={disabled || Boolean(keysReason ?? sourceReason)}
          aria-describedby={`${id}-key-hint`}
          onValueChange={(value) => onChange({ ...draft, keyId: value === "any" ? null : Number(value) })}
        />
        <p id={`${id}-key-hint`} class="text-caption text-muted-foreground">
          {keysReason ?? sourceReason ?? (draft.keyId === null
            ? "Keys with monthly credit left go first; when a key fails, the next one takes over."
            : `Tried first, also ahead of keys with monthly credit left; the other ${provider} keys take over when it fails.`)}
        </p>
      </div>
      <div class="flex items-start gap-2">
        <Checkbox
          id={`${id}-fallback`}
          checked={draft.fallback === "emulated"}
          disabled={disabled || Boolean(sourceReason)}
          aria-describedby={`${id}-fallback-hint`}
          onCheckedChange={(checked) => onChange({ ...draft, fallback: checked === true ? "emulated" : null, engine: checked === true ? startEngine() : draft.engine })}
        />
        <div class="grid gap-0.5">
          <Label for={`${id}-fallback`}>If no key can answer, use a subscription</Label>
          <p id={`${id}-fallback-hint`} class="text-caption text-muted-foreground">Otherwise such a request fails with 503.</p>
        </div>
      </div>
    </div>
  {/if}

  {#if usesEngine}
    <div class="grid gap-1.5">
      <p id={`${id}-engine`} class="text-body-sm font-medium">{draft.mode === "provider" ? "Fallback engine" : "Engine"}</p>
      <div role="radiogroup" aria-labelledby={`${id}-engine`} class="grid grid-cols-2 gap-2">
        {#each engines as value (value)}
          <ChoiceCard
            size="sm"
            title={`${BACKEND_LABEL[value]}${$fleet.isEnabled(value) ? "" : " (off)"}`}
            checked={engine === value}
            disabled={disabled || Boolean(engineReason)}
            onSelect={() => onChange({ ...draft, engine: value })}
          >
            {#snippet badge()}<span class="h-2.5 w-2.5 shrink-0 rounded-full" style:background-color={`hsl(var(--persona-${value}))`} aria-hidden="true"></span>{/snippet}
          </ChoiceCard>
        {/each}
      </div>
      {#if engineReason}<p class="text-caption text-muted-foreground">{engineReason}</p>{/if}
    </div>
  {/if}
</div>
