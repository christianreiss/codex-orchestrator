<script lang="ts">
  /**
   * The one control that chooses who answers, for an app key, a new key and an API: the API's own choice,
   * a subscription or the provider's API keys, all on one level. A choice nobody would answer is disabled
   * and says why. It edits a draft; the surrounding form saves it.
   */
  import Info from "@lucide/svelte/icons/info";
  import KeyRound from "@lucide/svelte/icons/key-round";
  import ChoiceList from "#lib/components/access/ChoiceList.svelte";
  import { Label } from "#lib/components/ui/label/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { InfoTip } from "#lib/components/ui/tooltip/index.ts";
  import { providerKeysQuery } from "#lib/api/provider-keys.ts";
  import type { ApiBackendEngine, ApiFallback, ApiSurfaceRow } from "#lib/api/types.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { missingCapabilityReason } from "#lib/auth/capabilities.ts";
  import { BACKEND_LABEL, summaryContext } from "./connection";
  import { CREDIT_PROVIDERS, FOLLOW_API, backendSummary, draftRoute, drainBlocked, engineDraft, followBlocked, menuProviderKeys, providerEngine, summaryPhrase, type BackendDraft } from "./gateway-model";

  type Props = {
    id: string;
    draft: BackendDraft;
    /** The saved choice: it stays offered, also when it no longer answers. */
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
  const provider = $derived(surface?.provider_label ?? "Provider");
  const context = $derived(summaryContext($fleet.isEnabled, keysQuery.data?.keys));

  const followReason = $derived(followBlocked(surface, context));
  const follow = $derived.by(() => {
    const now = surface ? `Now ${summaryPhrase(backendSummary(draftRoute(FOLLOW_API, surface), surface, context))}.` : "";
    return {
      value: "follow", label: "Follow the API", description: surface ? `${now} ${followReason ?? "Changes with the API."}` : "Uses whatever answers the API.",
      disabled: Boolean(followReason) && draft.mode !== "follow" && stored?.mode !== "follow",
    };
  });

  const providerReason = $derived.by(() => {
    if (sourceReason) return sourceReason;
    if (!surface) return "Loading the API.";
    const gate = providerEngine(surface);
    if (!$fleet.isEnabled(gate)) return `${BACKEND_LABEL[gate]} is switched off fleet-wide, which also stops the ${provider} key path.`;
    if ((surface.provider_keys?.usable ?? 0) === 0) return `No usable ${provider} key is stored yet.`;
    return null;
  });

  const ENGINES = Object.keys(BACKEND_LABEL) as ApiBackendEngine[];
  const engineChoice = (value: ApiBackendEngine) => ({ value, engine: value, label: `${BACKEND_LABEL[value]}${$fleet.isEnabled(value) ? "" : " (off)"}` });
  // Engines switched on fleet-wide, plus the chosen and the saved one so the way back stays visible when it is off.
  const offered = $derived(ENGINES.filter((value) => $fleet.isEnabled(value)
    || [draft, stored].some((route) => route?.mode === "subscription" && route.engine === value)
    || (Boolean(engineReason) && surface?.backend === value)));
  /** Why an engine cannot answer instead: leaving the provider changes the source, another engine changes the engine. */
  const engineBlocked = (value: ApiBackendEngine) => (draft.mode === "provider" && sourceReason) || (engineReason && value !== surface?.backend ? engineReason : null);

  const choices = $derived([
    ...(allowFollow ? [follow] : []),
    ...offered.map((value) => ({ ...engineChoice(value), aside: "Subscription", description: engineBlocked(value) || undefined, disabled: Boolean(engineBlocked(value)) })),
    {
      value: "provider", label: `${provider} API key`, icon: KeyRound, aside: "Billed per request",
      description: draft.mode !== "provider" && providerReason ? providerReason : `Sent unchanged to ${provider}, billed to your account there.`,
      disabled: draft.mode !== "provider" && Boolean(providerReason),
    },
  ]);
  function choose(value: string): void {
    if (value === "follow") onChange(FOLLOW_API);
    else if (value !== "provider") onChange(engineDraft(value as ApiBackendEngine));
    else if (draft.mode !== "provider") onChange({ mode: "provider", engine: draft.engine, keyId: null, fallback: null });
  }

  /** The engine behind a provider answer: the draft's, else the API's. */
  const engine = $derived<ApiBackendEngine | null>(draft.engine ?? surface?.backend ?? null);
  /** The engine a new takeover starts with: the current one while it is on, else the first that is. */
  const startEngine = () => (engine && (engineReason || $fleet.isEnabled(engine)) ? engine : $fleet.enabled[0] ?? engine);

  const draining = $derived(draft.fallback === "credit_drain");
  /** Only a provider whose keys can carry a monthly credit offers to spend nothing else. */
  const canDrain = $derived(draining || (surface?.provider !== undefined && CREDIT_PROVIDERS.includes(surface.provider)));
  const drainReason = $derived(draining || stored?.fallback === "credit_drain" ? null : drainBlocked(keysQuery.data?.keys, surface));
  const takeovers = $derived([
    { value: "never", label: "Never", description: "A request no key can answer fails (503)." },
    { value: "emulated", label: "When no key can answer", description: "Every key is tried first, also those without monthly credit, which are billed." },
    ...(canDrain ? [{ value: "credit_drain", label: "When the monthly credit is used up", description: drainReason ?? "Nothing is billed. Embeddings and the like then fail (402) until it renews.", disabled: Boolean(drainReason) }] : []),
  ]);
  function setTakeover(value: string): void {
    const fallback = (value === "never" ? null : value) as ApiFallback;
    onChange({ ...draft, fallback, engine: fallback && !draft.fallback ? startEngine() : draft.engine });
  }

  const keyOptions = $derived([
    { value: "any", label: `Any ${provider} key` },
    ...(keysQuery.data ? menuProviderKeys(keysQuery.data.keys, surface?.provider) : []).map((key) => ({
      value: String(key.id), label: `${key.label} (${key.hint})${key.reason ? ` · ${key.reason}` : ""}`, disabled: !key.usable && key.id !== draft.keyId,
    })),
  ]);
  const keysReason = $derived(sourceReason ?? (!$authStore.can("auth.read_metadata") ? missingCapabilityReason("auth.read_metadata") : keysQuery.isError ? "The provider keys could not be read." : null));
  const pinnedWithoutCredit = $derived(draining && draft.keyId !== null && keysQuery.data?.keys.some((key) => key.id === draft.keyId && !key.credit));
  const keyHint = $derived(
    keysReason ? keysReason
      : pinnedWithoutCredit ? "This key has no monthly credit, so it is not used while only credit is spent."
      : draining ? (draft.keyId === null ? "The key whose credit renews soonest goes first." : "Tried first while it has credit left, then the other keys with credit.")
      : draft.keyId === null ? "Keys with credit left go first. When one fails, the next takes over."
      : "Tried first, also before keys with credit left. The others take over if it fails.",
  );
</script>

<div class="grid min-w-0 gap-5">
  <ChoiceList label="Who answers" {choices} value={draft.mode === "subscription" ? draft.engine : draft.mode} onChange={choose} {disabled} />

  {#if draft.mode === "provider"}
    <div class="grid gap-1.5">
      <Label for={`${id}-key`}>Provider key</Label>
      <SimpleSelect
        id={`${id}-key`}
        class="w-full"
        value={draft.keyId === null ? "any" : String(draft.keyId)}
        options={keyOptions}
        placeholder="A stored key"
        disabled={disabled || Boolean(keysReason)}
        aria-describedby={`${id}-key-hint`}
        onValueChange={(value) => onChange({ ...draft, keyId: value === "any" ? null : Number(value) })}
      />
      <p id={`${id}-key-hint`} class="text-body-sm text-muted-foreground">{keyHint}</p>
    </div>
    <div class="grid gap-1.5">
      <div class="flex items-center gap-1">
        <p class="text-body font-medium" aria-hidden="true">A subscription takes over</p>
        <InfoTip label="About the takeover" side="top" class="-my-1 min-h-7 min-w-7 justify-center text-muted-foreground hover:text-foreground"><Info class="h-3.5 w-3.5" aria-hidden="true" />{#snippet content()}<div class="space-y-1.5 text-body-sm"><p>Only when a key could not take the request. Once the provider replied, even with an error, or did not reply in time, nobody else is asked.</p><p>A subscription cannot do embeddings, file uploads, batches, file search or code interpreters. Grok and Kimi Code take no images.</p></div>{/snippet}</InfoTip>
      </div>
      <ChoiceList label="A subscription takes over" choices={takeovers} value={draft.fallback ?? "never"} onChange={setTakeover} disabled={disabled || Boolean(sourceReason)} />
    </div>
    {#if draft.fallback}
      <div class="grid gap-1.5">
        <p class="text-body font-medium" aria-hidden="true">Which subscription</p>
        <ChoiceList label="Which subscription" columns={2} choices={ENGINES.filter((value) => $fleet.isEnabled(value) || value === engine).map(engineChoice)} value={engine} onChange={(value) => onChange({ ...draft, engine: value as ApiBackendEngine })} disabled={disabled || Boolean(engineReason)} />
        {#if engineReason}<p class="text-body-sm text-muted-foreground">{engineReason}</p>{/if}
      </div>
    {/if}
  {/if}
</div>
