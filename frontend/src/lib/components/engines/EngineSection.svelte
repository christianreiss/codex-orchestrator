<script lang="ts">
  /**
   * One engine as a settings page: whether it is on, what new sessions start with, its CLI version, its
   * own options, the folded "Expert" part and, while it is off, its removal. A switched-off engine stays
   * editable.
   */
  import { untrack, type Snippet } from "svelte";
  import { createQuery } from "@tanstack/svelte-query";
  import { resolve } from "$app/paths";
  import { accountsQuery } from "#lib/api/accounts.ts";
  import { modelDefaultsQuery } from "#lib/api/settings.ts";
  import { nativeSettingsApi, nativeSettingsKeys } from "#lib/api/nativeSettings.ts";
  import { needsAttention } from "#lib/components/accounts/account-state.ts";
  import { MoreLink, Notice, ReadGate, SettingsGroup, SettingsRow } from "#lib/components/page/index.ts";
  import TogglePolicy from "#lib/components/policies/TogglePolicy.svelte";
  import CdxSilentSection from "#lib/components/settings/CdxSilentSection.svelte";
  import ClaudeAutoCompactSection from "#lib/components/settings/ClaudeAutoCompactSection.svelte";
  import ClaudeFleetSettings from "#lib/components/settings/ClaudeFleetSettings.svelte";
  import CodexCompactionSection from "#lib/components/settings/CodexCompactionSection.svelte";
  import { expertSummary } from "#lib/components/settings/config-edit.ts";
  import EngineDestroyPanel from "#lib/components/settings/EngineDestroyPanel.svelte";
  import EngineMasterSwitches from "#lib/components/settings/EngineMasterSwitches.svelte";
  import EngineVersionSection from "#lib/components/settings/EngineVersionSection.svelte";
  import ModelPolicySection from "#lib/components/settings/ModelPolicySection.svelte";
  import NativeSettingsEditor from "#lib/components/settings/NativeSettingsEditor.svelte";
  import QuickModelDefaults from "#lib/components/settings/QuickModelDefaults.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { ENGINE_META, type Engine } from "#lib/constants/engines.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { scrollToAnchor } from "#lib/utils/anchor.ts";
  import ExpertSettings from "./ExpertSettings.svelte";

  let { engine }: { engine: Engine } = $props();

  const label = $derived(ENGINE_META[engine].label);
  const fleet = useFleetEngines();
  const config = createQuery(() => ({
    queryKey: nativeSettingsKeys.config(engine), queryFn: () => nativeSettingsApi.get(engine),
    enabled: $authStore.can("content.read"),
  }));
  const accounts = accountsQuery();
  const defaults = modelDefaultsQuery(untrack(() => engine));
  const mine = $derived(accounts.data?.accounts?.filter((account) => account.engine === engine));
  const broken = $derived(mine?.filter((account) => needsAttention(account)).length ?? 0);

  let expertOpen = $state(false);
  let nativeOpen = $state(false);
  let nativeUnsaved = $state(false);
  let profilesUnsaved = $state(false);
  const expertFacts = $derived(!config.data ? undefined : config.data.validation_error ? "Needs correction" : expertSummary(engine, config.data.settings));
  function review() {
    expertOpen = nativeOpen = true;
    scrollToAnchor(`${engine}-native-settings`);
  }
</script>

{#snippet expert(rows?: Snippet, unsaved = false)}
  <ExpertSettings {engine} bind:open={expertOpen} summary={unsaved || nativeUnsaved || profilesUnsaved ? "Unsaved changes" : expertFacts}>
    {@render rows?.()}
    {#if engine === "codex"}<NativeSettingsEditor {engine} profiles bind:unsaved={profilesUnsaved} />{/if}
    <NativeSettingsEditor {engine} bind:open={nativeOpen} bind:unsaved={nativeUnsaved} />
  </ExpertSettings>
{/snippet}

<section id="{engine}-defaults" aria-label={label} class="scroll-mt-20 space-y-8">
  {#if config.data?.validation_error}
    <Notice tone="warning" title="Saved configuration needs correction" description="Hosts get no new {label} configuration until it is fixed.">
      {#snippet action()}<Button variant="outline" size="sm" onclick={review}>Review native settings</Button>{/snippet}
    </Notice>
  {/if}

  <ReadGate what={`the ${label} settings`} reads={[defaults, $authStore.can("content.read") ? config : accounts]}>
    <SettingsGroup title="State" hideTitle>
      <EngineMasterSwitches {engine} />
      <SettingsRow label="Accounts" href={resolve(`accounts?engine=${engine}`)} value={mine ? `${mine.length} ${mine.length === 1 ? "account" : "accounts"}` : accounts.isError ? "Not available" : undefined}>
        {#snippet note()}{#if broken}<p class="text-body-sm text-warning">{broken} {broken === 1 ? "sign-in needs" : "sign-ins need"} you</p>{/if}{/snippet}
      </SettingsRow>
    </SettingsGroup>

    <SettingsGroup title="New sessions">
      {#snippet actions()}<MoreLink href={resolve("hosts")} label="Per-host exceptions" />{/snippet}
      <QuickModelDefaults {engine} />
      <ModelPolicySection {engine} />
    </SettingsGroup>

    <EngineVersionSection {engine} />

    {#if engine === "claude"}
      <ClaudeFleetSettings {expert}>
        <ClaudeAutoCompactSection />
        <TogglePolicy id="claude-account-dialog" />
        <TogglePolicy id="claude-own-memory" />
        <TogglePolicy id="claude-feedback-survey" />
      </ClaudeFleetSettings>
    {:else if engine === "codex"}
      <SettingsGroup id="codex-advanced" title="Codex options">
        <CdxSilentSection />
        <CodexCompactionSection />
      </SettingsGroup>
      {@render expert()}
    {:else}
      <!-- These two have no options of their own; the old address of that group leads here. -->
      <div id="{engine}-advanced" class="scroll-mt-20">{@render expert()}</div>
    {/if}

    {#if $fleet.known && $fleet.disabled.includes(engine)}<EngineDestroyPanel {engine} />{/if}
  </ReadGate>
</section>
