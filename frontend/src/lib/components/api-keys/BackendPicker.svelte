<script lang="ts">
  /**
   * The one control that chooses a backend, for a gateway key, a new key and an
   * API: follow the API, one of the engines, or the provider's API keys, all on
   * one level. A choice nobody would answer is disabled and says why. It edits a
   * draft; the surrounding form saves it.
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
  import { FOLLOW_API, backendSummary, draftRoute, engineDraft, followBlocked, menuProviderKeys, providerEngine, summaryPhrase, type BackendDraft } from "./gateway-model";

  type Props = {
    id: string;
    draft: BackendDraft;
    /** The saved backend: it stays offered, also when it no longer answers. */
    stored?: BackendDraft;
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
  let { id, draft, stored, surface, allowFollow = false, disabled = false, engineReason = null, sourceReason = null, onChange }: Props = $props();

  const fleet = useFleetEngines();
  const keysQuery = providerKeysQuery();
  // Subscribe now: read first inside the select's portaled content, the list never arrived there.
  $effect(() => {
    void keysQuery.data;
  });
  const canReadKeys = $derived($authStore.can("auth.read_metadata"));
  const provider = $derived(surface?.provider_label ?? "Provider");

  const context = $derived(summaryContext($fleet.isEnabled, keysQuery.data?.keys));
  const words = (route: BackendDraft) => summaryPhrase(backendSummary(draftRoute(route, surface), surface, context));
  const followReason = $derived(followBlocked(surface, context));
  const followDisabled = $derived(Boolean(followReason) && draft.mode !== "follow" && stored?.mode !== "follow");

  const providerReason = $derived.by(() => {
    if (sourceReason) return sourceReason;
    if (!surface) return "Loading the API.";
    const gate = providerEngine(surface);
    if (!$fleet.isEnabled(gate)) return `${BACKEND_LABEL[gate]} is switched off fleet-wide, which also stops the ${provider} key path.`;
    if ((surface.provider_keys?.usable ?? 0) === 0) return `No usable ${provider} key is stored yet.`;
    return null;
  });

  const ENGINES = Object.keys(BACKEND_LABEL) as ApiBackendEngine[];
  const engineTitle = (value: ApiBackendEngine) => `${BACKEND_LABEL[value]}${$fleet.isEnabled(value) ? "" : " (off)"}`;
  // Engines switched on fleet-wide, plus the chosen and the saved one so the way back stays visible when it is off.
  const engineChoices = $derived(ENGINES.filter((value) => $fleet.isEnabled(value)
    || [draft, stored].some((route) => route?.mode === "subscription" && route.engine === value)
    || (Boolean(engineReason) && surface?.backend === value)));
  /** Why an engine cannot answer instead: leaving the provider changes the source, another engine changes the engine. */
  const engineBlocked = (value: ApiBackendEngine) => (draft.mode === "provider" && sourceReason) || (engineReason && value !== surface?.backend ? engineReason : null);

  /** The engine behind a provider answer: the draft's, else the API's. */
  const engine = $derived<ApiBackendEngine | null>(draft.engine ?? surface?.backend ?? null);
  const fallbackEngines = $derived(ENGINES.filter((value) => $fleet.isEnabled(value) || value === engine));

  /** The engine a new fallback starts with: the current one while it is on, else the first that is. */
  const startEngine = () => (engine && (engineReason || $fleet.isEnabled(engine)) ? engine : $fleet.enabled[0] ?? engine);

  const keyOptions = $derived([
    { value: "any", label: `Any ${provider} key, in failover order` },
    ...(keysQuery.data ? menuProviderKeys(keysQuery.data.keys, surface?.provider) : []).map((key) => ({
      value: String(key.id), label: `${key.label} (${key.hint})${key.reason ? ` · ${key.reason}` : ""}`, disabled: !key.usable && key.id !== draft.keyId,
    })),
  ]);
  const keysReason = $derived(!canReadKeys ? missingCapabilityReason("auth.read_metadata") : keysQuery.isError ? "The provider keys could not be read." : null);
</script>

{#snippet dot(value: ApiBackendEngine)}<span class="h-2.5 w-2.5 shrink-0 rounded-full" style:background-color={`hsl(var(--persona-${value}))`} aria-hidden="true"></span>{/snippet}

<div class="grid min-w-0 gap-3">
  <div role="radiogroup" aria-label="Backend" class="grid gap-2">
    {#if allowFollow}
      <ChoiceCard
        size="sm"
        title="Follow the API"
        description={!surface ? "Uses whatever answers the API." : followReason ? `Now ${words(FOLLOW_API)}. ${followReason}` : `Now ${words(FOLLOW_API)}. Changes with the API.`}
        checked={draft.mode === "follow"}
        disabled={disabled || followDisabled}
        onSelect={() => onChange(FOLLOW_API)}
      />
    {/if}
    {#each engineChoices as value (value)}
      <ChoiceCard
        size="sm"
        title={engineTitle(value)}
        description={engineBlocked(value) || "Answers and spends its subscription quota."}
        checked={draft.mode === "subscription" && draft.engine === value}
        disabled={disabled || Boolean(engineBlocked(value))}
        onSelect={() => onChange(engineDraft(value))}
      >
        {#snippet badge()}{@render dot(value)}{/snippet}
      </ChoiceCard>
    {/each}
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

  {#if draft.mode === "provider" && draft.fallback === "emulated"}
    <div class="grid gap-1.5">
      <p id={`${id}-engine`} class="text-body-sm font-medium">Fallback engine</p>
      <div role="radiogroup" aria-labelledby={`${id}-engine`} class="grid grid-cols-2 gap-2">
        {#each fallbackEngines as value (value)}
          <ChoiceCard
            size="sm"
            title={engineTitle(value)}
            checked={engine === value}
            disabled={disabled || Boolean(engineReason)}
            onSelect={() => onChange({ ...draft, engine: value })}
          >
            {#snippet badge()}{@render dot(value)}{/snippet}
          </ChoiceCard>
        {/each}
      </div>
      {#if engineReason}<p class="text-caption text-muted-foreground">{engineReason}</p>{/if}
    </div>
  {/if}
</div>
