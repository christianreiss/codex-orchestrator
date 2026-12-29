<script lang="ts">
  import { resolve } from "$app/paths";
  import { ReadGate, SettingsGroup, SettingsRow } from "#lib/components/page/index.ts";
  import type { Capability } from "#lib/auth/capabilities.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import SessionControls from "#lib/components/portal/SessionControls.svelte";
  import TogglePolicy from "#lib/components/policies/TogglePolicy.svelte";
  import AuthorizationPolicy from "#lib/components/policies/AuthorizationPolicy.svelte";
  import AgentCoordinationSettings from "../AgentCoordinationSettings.svelte";
  import AgentSupervisorSettings from "../AgentSupervisorSettings.svelte";
  import CallSettings from "../CallSettings.svelte";
  import ChattySettings from "#lib/components/chatty/ChattySettings.svelte";
  import ModelTierBoard from "../ModelTierBoard.svelte";
  import { apiKeysInChatQuery, modelTierCheckQuery } from "#lib/api/settings.ts";

  const reads = [apiKeysInChatQuery(), modelTierCheckQuery()];
</script>

<!-- A setting this role may not even read: its row says so instead of asking the server and failing. -->
{#snippet noAccess(id: string, label: string, description: string, capability: Capability)}
  <SettingsRow {id} {label} {description} value="No access">
    {#snippet note()}<p class="text-body-sm text-muted-foreground">Seeing this needs <code class="font-mono text-caption">{capability}</code>.</p>{/snippet}
  </SettingsRow>
{/snippet}

<ReadGate what="these settings" reads={reads}>
  <SettingsGroup id="agents" title="Sessions and teamwork">
    {#if $authStore.can("agent_portal.manage")}<SessionControls />
    {:else}{@render noAccess("agent-sessions", "Agent sessions", "Records sessions, so you can follow and answer agents from here and from Android.", "agent_portal.manage")}{/if}
    <CallSettings />
    <AgentCoordinationSettings />
    <AgentSupervisorSettings />
  </SettingsGroup>
  <SettingsGroup title="What agents are told">
    <SettingsRow label="Agent rules" value="Library" href={resolve("library/agent-rules")} />
    <TogglePolicy id="api-keys-in-chat" />
    <TogglePolicy id="model-tier-check" />
    <TogglePolicy id="subagent-model-selection" />
    <ModelTierBoard />
  </SettingsGroup>
  <ChattySettings />
  <SettingsGroup title="Console access">
    {#if $authStore.can("security.manage_authorization")}<AuthorizationPolicy />
    {:else}{@render noAccess("authorization", "Role checks", "How strictly each role's permissions are checked.", "security.manage_authorization")}{/if}
  </SettingsGroup>
</ReadGate>
