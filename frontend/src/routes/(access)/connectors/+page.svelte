<script lang="ts">
  /** Chat apps that use this fleet: who is connected, how to connect one, and the most an app can be given. `?request=` is an app asking for access. */
  import type { Snippet } from "svelte";
  import { page } from "$app/state";
  import { toast } from "svelte-sonner";
  import { connectorConfig, connectorConnections, createPolicyMutation, type Policy } from "#lib/api/connectors.ts";
  import { Notice, PageShell, StateBlock } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { ConfirmGate, isConfirmCancelled } from "#lib/components/ui/confirm-gate.svelte.ts";
  import ConnectApp from "#lib/components/connectors/ConnectApp.svelte";
  import ConnectionsList from "#lib/components/connectors/ConnectionsList.svelte";
  import ConnectorPolicy from "#lib/components/connectors/ConnectorPolicy.svelte";
  import ConsentRequest from "#lib/components/connectors/ConsentRequest.svelte";
  import { appName, CHAT_APPS, endedBy } from "#lib/components/connectors/connector-model.ts";
  import HiddenEngineNote from "#lib/components/engines/HiddenEngineNote.svelte";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { list as words, plural, type Verdict } from "#lib/verdict/verdict.ts";

  const config = connectorConfig();
  const connections = connectorConnections();
  const c = $derived(config.data);
  const connected = $derived(connections.data?.connections);
  const request = $derived(page.url.searchParams.get("request"));
  const running = $derived(!!c?.ready && c.policy.enabled);
  /** A fresh server allows nothing: an app could be connected and then do nothing at all. */
  const nothingAllowed = $derived(!!c && !Object.keys(c.policy.ceiling.categories).length);

  // An app that fronts a switched-off engine is not offered; the policy and its connections stay as they are.
  const fleet = useFleetEngines();
  const apps = $derived(CHAT_APPS.filter((app) => $fleet.isEnabled(app.engine)));

  const verdict = $derived.by((): Verdict | null => {
    if (!running || !connected) return null;
    if (!connected.length) return { lead: { text: "No chat app is connected yet", tone: "muted" }, parts: [] };
    const unused = connected.filter((connection) => !connection.last_call_at).length;
    return { lead: { text: plural(connected.length, "chat app connected", "chat apps connected"), tone: "muted" }, parts: unused ? [{ text: `${unused} never used`, tone: "muted" }] : [] };
  });

  // Every change of the policy comes through here: one that ends connections asks first.
  const policy = createPolicyMutation();
  const gate = new ConfirmGate<Policy>();
  const ends = $derived(gate.value ? endedBy(gate.value, connected ?? []) : []);
  const stopped = $derived(gate.value && c ? CHAT_APPS.filter((app) => c.policy.providers[app.id] && !gate.value!.providers[app.id]).map((app) => app.name) : []);
  async function save(next: Policy): Promise<void> {
    if (!c) return;
    const narrows = (c.policy.enabled && !next.enabled) || CHAT_APPS.some((app) => c.policy.providers[app.id] && !next.providers[app.id]);
    // Without the list nobody can say what would end, so that asks too.
    if (narrows && (!connected || endedBy(next, connected).length)) return gate.ask(next);
    await policy.mutateAsync(next);
  }
  let switchError = $state<string | null>(null);
  async function turn(on: boolean): Promise<void> {
    if (!c) return;
    switchError = null;
    try {
      await save({ ...$state.snapshot(c.policy), enabled: on } as Policy);
      toast.success(on ? "Chat apps can connect" : "Connectors are off");
    } catch (err) {
      if (!isConfirmCancelled(err)) switchError = `Could not turn connectors ${on ? "on" : "off"}: ${err instanceof Error ? err.message : "the server returned no reason"}`;
    }
  }
</script>

<!-- A note above what follows; alone on the page it is the page. -->
{#snippet notRunning(title: string, description: string, follows: boolean, action?: Snippet)}
  {#if follows}<Notice {title} {description} {action} />{:else}<StateBlock state="disabled" message={title} {description} {action} />{/if}
{/snippet}
{#snippet turnOn()}<Button variant="outline" size="sm" disabled={policy.isPending} onclick={() => void turn(true)}>Turn connectors on</Button>{/snippet}

{#if request && c}
  <ConsentRequest {c} {request} />
{:else}
  <PageShell
    title="Connectors" {verdict} width="narrow" class="connectors"
    toggle={c?.can_manage ? { label: "Chat apps may connect", checked: c.policy.enabled, disabled: policy.isPending || (!c.ready && !c.policy.enabled), disabledReason: c.ready ? undefined : "This server needs a public address first.", hint: "Turning it off ends every connection.", onChange: (next) => void turn(next) } : undefined}
  >
    {#if config.error && !c}
      <StateBlock state="error" cause={config.error} message={`Could not load the connector settings: ${config.error.message}`} onRetry={() => void config.refetch()} />
    {:else if !c}
      <StateBlock state="loading" rows={4} message="Loading connectors" />
    {:else}
      <div class="space-y-9">
        {#if switchError}<StateBlock state="error" message={switchError} />{/if}
        {#if !c.ready}
          {@render notRunning("This server has no public address", c.can_manage ? "Chat apps come over the internet: set CONNECTOR_PUBLIC_BASE_URL to a public https address." : "Chat apps come over the internet. An administrator has to set the address up first.", c.can_manage || !!connected?.length)}
        {:else if !c.policy.enabled}
          {@render notRunning("Connectors are off", c.can_manage ? "ChatGPT, Claude, Grok and Kimi Code cannot use this fleet." : "No chat app can use this fleet. An administrator can turn them on.", c.can_manage || !!connected?.length, c.can_manage ? turnOn : undefined)}
        {/if}
        {#if running && nothingAllowed}
          <Notice title="Apps may do nothing yet" description={c.can_manage ? "Choose what they may do before you connect one." : "An administrator has to choose first what they may do."}>
            {#snippet action()}{#if c.can_manage}<Button variant="outline" size="sm" href="#connector-hosts">Choose</Button>{/if}{/snippet}
          </Notice>
        {/if}
        {#if running || connected?.length}<ConnectionsList {connections} {c} />{/if}
        {#if running}<div class="space-y-2"><ConnectApp {c} {apps} connections={connected} /><HiddenEngineNote count={CHAT_APPS.length - apps.length} /></div>{/if}
        {#if c.can_manage}<ConnectorPolicy {c} {apps} {save} />{/if}
      </div>
    {/if}
  </PageShell>
{/if}

<ConfirmDialog
  bind:open={gate.open}
  title={gate.value?.enabled ? `Stop ${words(stopped)} from connecting?` : "Turn connectors off?"}
  description={`${connected ? `This ends ${plural(ends.length, "connection", "connections")}` : "This ends their connections"} at once. ${gate.value?.enabled ? "It has" : "Each app has"} to be connected again later.`}
  confirmLabel={gate.value?.enabled ? "Save and disconnect" : "Turn off and disconnect"}
  destructive
  busy={gate.busy}
  error={gate.error}
  onConfirm={() => void gate.confirm((next) => policy.mutateAsync(next), "Could not save")}
  onClose={() => gate.cancel()}
/>
