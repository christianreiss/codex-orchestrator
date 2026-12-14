<script lang="ts">
  import { page } from "$app/state";
  import { resolve } from "$app/paths";
  import { PageShell, StateBlock } from "#lib/components/page/index.ts";
  import { hostDetailQuery } from "#lib/api/hosts.ts";
  import { insecureApprovalsQuery } from "#lib/api/insecure.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { hostAttention } from "#lib/components/hosts/hostAttention.ts";
  import { hostDetailVerdict } from "#lib/components/hosts/hosts-verdict.ts";
  import { accessDenied } from "#lib/api/access-denied.ts";
  import HostStatusStrip from "#lib/components/hosts/detail/HostStatusStrip.svelte";
  import SettingsDisclosure from "#lib/components/hosts/detail/SettingsDisclosure.svelte";
  import AccessSection from "#lib/components/hosts/detail/AccessSection.svelte";
  import AdvancedSection from "#lib/components/hosts/detail/AdvancedSection.svelte";
  import AgentInstructions from "#lib/components/hosts/detail/AgentInstructions.svelte";
  import DeleteHost from "#lib/components/hosts/detail/DeleteHost.svelte";
  import EnginesSection from "#lib/components/hosts/detail/EnginesSection.svelte";
  import HostAttention from "#lib/components/hosts/detail/HostAttention.svelte";
  import RtkSettings from "#lib/components/settings/RtkSettings.svelte";
  import InstallCommand from "#lib/components/hosts/detail/InstallCommand.svelte";
  import NetworkSection from "#lib/components/hosts/detail/NetworkSection.svelte";
  import SecretScope from "#lib/components/hosts/detail/SecretScope.svelte";
  import { hostEngines } from "#lib/api/hosts.ts";
  import { setPageLabel } from "#lib/stores/page-label.ts";

  const id = $derived(page.params.id ?? "");
  const detail = $derived(hostDetailQuery(id));
  const host = $derived(detail.data?.host);
  // The breadcrumb names the host, not "Host #id".
  $effect(() => {
    if (host?.fqdn) return setPageLabel(page.url.pathname, host.fqdn);
  });

  let now = $state(Date.now());
  $effect(() => {
    const timer = setInterval(() => { now = Date.now(); }, 1000);
    return () => clearInterval(timer);
  });
  let installer = $state<InstallCommand>();

  // One attention list feeds the verdict sentence and "What to do" (Direction C).
  const fleet = useFleetEngines();
  const approvals = insecureApprovalsQuery();
  const waiting = $derived(
    (approvals.data?.requests ?? []).some(
      (r) => r.host_id === host?.id && r.status === "pending" && r.live !== false && (!r.expires_at || Date.parse(r.expires_at) > now),
    ),
  );
  const items = $derived(host ? hostAttention(host, { pendingApproval: waiting, disabledEngines: $fleet.disabled }) : []);
  const verdict = $derived(
    hostDetailVerdict(items, approvals.data !== undefined ? "ok" : approvals.isError ? (accessDenied(approvals.error) ? "denied" : "error") : "pending"),
  );
</script>

{#if detail.isLoading}
  <PageShell title="Host" width="narrow"><StateBlock state="loading" rows={5} /></PageShell>
{:else if detail.isError || !host || !detail.data}
  <PageShell title="Host" width="narrow">
    <StateBlock state="error" cause={detail.error} message={`Could not load this host: ${detail.error?.message ?? "not found"}`} onRetry={() => void detail.refetch()} />
    <a href={resolve("hosts")} class="text-body-sm underline">Back to all hosts</a>
  </PageShell>
{:else}
  <PageShell title={host.fqdn} monoTitle width="narrow" {verdict}>
    {#snippet actions()}
      <InstallCommand bind:this={installer} {id} fqdn={host.fqdn} curlInsecure={host.curl_insecure} {host} />
    {/snippet}
    {#snippet subheader()}<HostStatusStrip {host} {now} />{/snippet}

    <HostAttention {items} {id} onInstall={() => void installer?.mint()} />
    <!-- Settings are collapsed (Direction C); network and advanced keep their own rules for opening. -->
    {#key id}
      <SettingsDisclosure title="Settings" summary="Engines, access, agent instructions, secret scope, output filtering" testId="host-settings">
        <div class="grid gap-x-10 gap-y-6 md:grid-cols-2">
          <EnginesSection {host} {id} />
          <AccessSection {host} {id} />
        </div>
        <AgentInstructions {id} fqdn={host.fqdn} />
        <SecretScope {id} />
        <RtkSettings hostId={id} engines={hostEngines(host)} />
      </SettingsDisclosure>
    {/key}
    <NetworkSection {host} {id} />
    <AdvancedSection data={detail.data} {id} />
    <DeleteHost {id} fqdn={host.fqdn} />
  </PageShell>
{/if}
