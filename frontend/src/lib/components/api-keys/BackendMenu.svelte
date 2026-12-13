<script lang="ts">
  /**
   * "Change backend": one menu that moves an API or a gateway key onto its
   * default, a subscription engine, or the provider's keys (any key in failover
   * order, or one key first). A choice applies immediately (INT-3); the parent
   * asks first only where billing a provider account starts (INT-4). The
   * fallback group appears only on a provider choice.
   */
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ChevronDown from "@lucide/svelte/icons/chevron-down";
  import LoaderCircle from "@lucide/svelte/icons/loader-circle";
  import type { ApiBackendEngine, ApiFallback } from "#lib/api/types.ts";
  import { choiceLabel, choiceValue, parseChoiceValue, type BackendChoice, type MenuProviderKey } from "./gateway-model";

  type EngineOption = { engine: ApiBackendEngine; label: string; disabled?: boolean; reason?: string };
  type Props = {
    id: string;
    /** Names the row for assistive tech, e.g. "/v1" or "key ci-runner". */
    target: string;
    current: BackendChoice;
    /** The fallback on a provider choice; ignored otherwise. */
    fallback: ApiFallback;
    /** "API default (Subscription, Codex)" for a key, "Default (Codex subscription)" for an API. */
    defaultLabel: string;
    engines: EngineOption[];
    providerLabel: string;
    /** Null while the provider keys cannot be read. */
    providerKeys: MenuProviderKey[] | null;
    /** Why the provider items cannot be chosen (capability, engine off, keys unreadable); null when they can. */
    providerReason?: string | null;
    /** Why engine and default items cannot be chosen; null when they can. */
    engineReason?: string | null;
    /** Why nothing can be chosen (missing capability); disables the trigger. */
    disabledReason?: string | null;
    pending?: boolean;
    onChoose: (choice: BackendChoice) => void;
    onFallback: (fallback: ApiFallback) => void;
  };
  let {
    id, target, current, fallback, defaultLabel, engines, providerLabel, providerKeys,
    providerReason = null, engineReason = null, disabledReason = null, pending = false, onChoose, onFallback,
  }: Props = $props();

  const value = $derived(choiceValue(current));
  const label = $derived(
    choiceLabel(current, {
      defaultLabel,
      engineLabel: (engine) => engines.find((option) => option.engine === engine)?.label ?? engine,
      providerLabel,
      keyLabel: (keyId) => providerKeys?.find((key) => key.id === keyId)?.label,
    }),
  );
  const onProvider = $derived(current.kind === "provider");

  function choose(next: string) {
    const choice = parseChoiceValue(next);
    if (choice && next !== value) onChoose(choice);
  }
</script>

<DropdownMenu.Root>
  <DropdownMenu.Trigger disabled={Boolean(disabledReason) || pending}>
    {#snippet child({ props })}
      <span title={disabledReason ?? undefined}>
        <Button
          {...props}
          {id}
          variant="outline"
          size="sm"
          class="max-w-[18.5rem] justify-between gap-2"
          aria-label={`Change backend of ${target}: ${label}${onProvider && fallback === "emulated" ? ", then subscription" : ""}`}
        >
          <span class="truncate">{label}{#if onProvider && fallback === "emulated"}<span class="text-muted-foreground">, then subscription</span>{/if}</span>
          {#if pending}
            <LoaderCircle class="size-4 shrink-0 animate-spin" aria-hidden="true" />
          {:else}
            <ChevronDown class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          {/if}
        </Button>
      </span>
    {/snippet}
  </DropdownMenu.Trigger>
  <DropdownMenu.Content align="start" class="w-72">
    <!-- bits-ui throws when a Label has no Group around it. -->
    <DropdownMenu.Group>
      <DropdownMenu.Label class="text-caption font-medium text-muted-foreground">Change backend</DropdownMenu.Label>
      <DropdownMenu.RadioGroup {value} onValueChange={choose} aria-label="Default">
        <DropdownMenu.RadioItem value="default" disabled={Boolean(engineReason)} title={engineReason ?? undefined}>{defaultLabel}</DropdownMenu.RadioItem>
      </DropdownMenu.RadioGroup>
    </DropdownMenu.Group>
    <DropdownMenu.Separator />
    <DropdownMenu.Group>
      <DropdownMenu.Label class="text-caption font-medium text-muted-foreground">Engines</DropdownMenu.Label>
      <DropdownMenu.RadioGroup {value} onValueChange={choose} aria-label="Engines">
        {#each engines as option (option.engine)}
          {@const reason = engineReason ?? option.reason ?? null}
          <DropdownMenu.RadioItem value={`engine:${option.engine}`} disabled={Boolean(engineReason) || option.disabled} title={reason ?? undefined}>
            {option.label}{#if option.disabled}<span class="text-caption text-muted-foreground">(off)</span>{/if}
          </DropdownMenu.RadioItem>
        {/each}
      </DropdownMenu.RadioGroup>
    </DropdownMenu.Group>
    <DropdownMenu.Separator />
    <DropdownMenu.Group>
      <DropdownMenu.Label class="text-caption font-medium text-muted-foreground">API keys ({providerLabel})</DropdownMenu.Label>
      {#if providerReason}
        <p class="px-2.5 pb-1.5 text-caption text-muted-foreground">{providerReason}</p>
      {/if}
      <DropdownMenu.RadioGroup {value} onValueChange={choose} aria-label={`${providerLabel} API keys`}>
        <DropdownMenu.RadioItem value="key:any" disabled={Boolean(providerReason)}>
          <span class="min-w-0">Any {providerLabel} key<span class="block text-caption text-muted-foreground">Failover order</span></span>
        </DropdownMenu.RadioItem>
        {#each providerKeys ?? [] as key (key.id)}
          <DropdownMenu.RadioItem value={`key:${key.id}`} disabled={Boolean(providerReason) || !key.usable} title={key.reason ?? undefined}>
            <span class="min-w-0">
              <span class="block truncate">{key.label}</span>
              <span class="block font-mono text-caption text-muted-foreground">{key.hint}{#if key.reason}<span class="font-sans"> · {key.reason}</span>{/if}</span>
            </span>
          </DropdownMenu.RadioItem>
        {/each}
      </DropdownMenu.RadioGroup>
    </DropdownMenu.Group>
    {#if onProvider}
      <DropdownMenu.Separator />
      <DropdownMenu.Group>
        <DropdownMenu.Label class="text-caption font-medium text-muted-foreground">If no key can answer</DropdownMenu.Label>
        <DropdownMenu.RadioGroup
          value={fallback === "emulated" ? "emulated" : "none"}
          onValueChange={(next) => { const wanted = next === "emulated" ? "emulated" : null; if (wanted !== fallback) onFallback(wanted); }}
          aria-label="If no key can answer"
        >
          <DropdownMenu.RadioItem value="none">Fail (503)</DropdownMenu.RadioItem>
          <DropdownMenu.RadioItem value="emulated">Use the subscription</DropdownMenu.RadioItem>
        </DropdownMenu.RadioGroup>
      </DropdownMenu.Group>
    {/if}
  </DropdownMenu.Content>
</DropdownMenu.Root>
