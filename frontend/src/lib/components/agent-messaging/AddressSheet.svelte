<script lang="ts">
  /** One agent's address in a side sheet: whether it takes messages, its alias, its watchdog, and where it runs. */
  import { toast } from "svelte-sonner";
  import { agentAddressAliasMutation, agentAddressEnabledMutation, agentAddressIneligibleReasonLabel, agentAddressToggleDisabled, type AgentAdminAddress } from "#lib/api/agentMessaging.ts";
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import { EditorForm, Fact, Facts, ReadOnly, rowReport, SettingsGroup, SettingsRow, StatusDot, Timestamp } from "#lib/components/page/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { engineLabel } from "#lib/constants/engines.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { routeLabel, type presenceState } from "./messaging-words";
  import WatchdogRow from "./WatchdogRow.svelte";

  let { open, address, state: now, onClose }: { open: boolean; address: AgentAdminAddress | null; state: ReturnType<typeof presenceState> | null; onClose: () => void } = $props();
  const canManage = $derived($authStore.can("agent_messaging.manage"));
  const uid = $props.id();

  const receive = agentAddressEnabledMutation({ onSuccess: (_data, { enabled }) => { toast.success(enabled ? "It receives messages again" : "It receives no more messages; what waited for it was canceled"); } });
  const barred = $derived(!!address && agentAddressToggleDisabled(address));
  const why = $derived(address && !address.eligible ? agentAddressIneligibleReasonLabel(address.ineligible_reason) : null);

  const stored = $derived(address?.alias?.replace(/^agent:/, "") ?? "");
  let draft = $state<string | null>(null);
  let aliasOpen = $state(false);
  const alias = $derived(draft ?? stored);
  const aliasDirty = $derived(alias.trim() !== stored);
  const rename = agentAddressAliasMutation({ onSuccess: (_data, { alias: next }) => { draft = null; aliasOpen = false; toast.success(next ? "Alias saved" : "Alias removed"); } });
  // Another agent's sheet starts without the draft of the last one.
  let last: string | undefined;
  $effect.pre(() => {
    if (address?.id === last) return;
    last = address?.id;
    draft = null;
    aliasOpen = false;
    rename.reset();
    receive.reset();
  });
</script>

<Sheet.Root {open} onOpenChange={(next) => { if (!next) onClose(); }}>
  <Sheet.Content side="right" class="flex w-full flex-col gap-6 sm:max-w-xl">
    {#if address && now}
      <Sheet.Header>
        <Sheet.Title class="[overflow-wrap:anywhere]">{routeLabel(address)}</Sheet.Title>
        <Sheet.Description><span class="flex flex-wrap items-baseline gap-x-2"><StatusDot state={now.dot} class="translate-y-[-1px]" /><span class="font-medium text-foreground">{now.words}</span>{#if now.note}<span>{now.note}</span>{/if}</span></Sheet.Description>
      </Sheet.Header>

      {#if !canManage}<ReadOnly needs="agent_messaging.manage" />{/if}
      <SettingsGroup title="Options" hideTitle>
        <SettingsRow label="Receives messages" labelFor="{uid}-receive" description={barred ? (why ?? undefined) : address.enabled ? "Switching it off cancels what waits for it" : undefined} {...rowReport(receive)}>
          {#snippet control()}
            <Switch
              id="{uid}-receive" disabled={!canManage || receive.isPending || barred}
              aria-label={address.enabled ? `Disable ${routeLabel(address)}` : address.eligible ? `Enable ${routeLabel(address)}` : `Cannot enable ${routeLabel(address)}: ${why ?? "address is not eligible"}`}
              bind:checked={() => address.enabled, (enabled) => receive.mutate({ id: address.id, enabled })}
            />
          {/snippet}
        </SettingsRow>
        {#if canManage}
          <SettingsRow label="Alias" value={stored || "None"} dirty={aliasDirty} bind:open={aliasOpen}>
            <EditorForm label="Alias" dirty={aliasDirty} pending={rename.isPending} error={rename.error} saveLabel="Save alias" onSave={() => rename.mutate({ id: address.id, alias: alias.trim() || null })} onReset={() => (draft = null)}>
              <FormField id="{uid}-alias" label="Another name for it" hint="Lowercase letters, digits, dot, underscore or dash; empty removes it">
                {#snippet children({ describedBy, invalid })}<Input id="{uid}-alias" class="font-mono" bind:value={() => alias, (next) => (draft = next)} aria-describedby={describedBy} aria-invalid={invalid} autocomplete="off" spellcheck={false} />{/snippet}
              </FormField>
            </EditorForm>
          </SettingsRow>
        {:else}<SettingsRow label="Alias" value={stored || "None"} />{/if}
        {#key address.id}<WatchdogRow target={address.address} {canManage} eligible={address.eligible && address.continuity === "native"} />{/key}
      </SettingsGroup>

      <Facts>
        <Fact label="Host"><span class="[overflow-wrap:anywhere]">{address.fqdn ?? "Unknown"}</span>{#if address.host_secure === false}<span class="text-muted-foreground">, insecure</span>{/if}</Fact>
        <Fact label="Engine"><span class="flex items-baseline gap-1.5"><EngineMark engine={address.engine} class="self-center" />{engineLabel(address.engine)}</span></Fact>
        <Fact label="Engines on the host">{#if address.host_engines?.length}<span class="flex flex-wrap items-center gap-2">{#each address.host_engines as engine (engine)}<EngineMark {engine} labelled />{/each}</span>{:else}None{/if}</Fact>
        <Fact label="User" value={address.username} />
        <Fact label="Directory" value={address.cwd} mono />
        <Fact label="A message continues">{address.continuity === "native" ? "The same session" : "A new session"}</Fact>
        <Fact label="Waiting messages" value={address.queue_depth} />
        <Fact label="Last seen"><Timestamp value={address.last_seen_at} fallback="Never" /></Fact>
        <Fact label="Address"><span class="flex items-start gap-1"><span class="min-w-0 break-all font-mono text-body-sm">{address.address}</span><CopyButton value={address.address} variant="ghost" size="icon-sm" class="-my-1.5 shrink-0" aria-label={`Copy address ${address.address}`} toastMessage="Address copied" /></span></Fact>
      </Facts>
    {/if}
  </Sheet.Content>
</Sheet.Root>
