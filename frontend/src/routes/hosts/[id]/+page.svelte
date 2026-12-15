<script lang="ts">
  import { page } from "$app/state";
  import { resolve } from "$app/paths";
  import { PageShell, StateBlock } from "#lib/components/page/index.ts";
  import { hostDetailQuery } from "#lib/api/hosts.ts";
  import { insecureApprovalsQuery } from "#lib/api/insecure.ts";
  import { hostAttention } from "#lib/components/hosts/hostAttention.ts";
  import { hostDetailVerdict } from "#lib/components/hosts/hosts-verdict.ts";
  import { accessDenied } from "#lib/api/access-denied.ts";
  import { actionableRequests } from "#lib/components/hosts/access-requests.ts";
  import HostUpdateSteps from "#lib/components/hosts/HostUpdateSteps.svelte";
  import HostStatusStrip from "#lib/components/hosts/detail/HostStatusStrip.svelte";
  import SettingsDisclosure from "#lib/components/hosts/detail/SettingsDisclosure.svelte";
  import AccessSection from "#lib/components/hosts/detail/AccessSection.svelte";
  import AdvancedSection from "#lib/components/hosts/detail/AdvancedSection.svelte";
  import AgentInstructions from "#lib/components/hosts/detail/AgentInstructions.svelte";
  import DeleteHost from "#lib/components/hosts/detail/DeleteHost.svelte";
  import RenewHostKey from "#lib/components/hosts/detail/RenewHostKey.svelte";
  import EnginesSection from "#lib/components/hosts/detail/EnginesSection.svelte";
  import HostAttention from "#lib/components/hosts/detail/HostAttention.svelte";
  import HostRemovalNotice from "#lib/components/hosts/detail/HostRemovalNotice.svelte";
  import RtkSettings from "#lib/components/settings/RtkSettings.svelte";
  import HostHousekeeping from "#lib/components/hosts/detail/HostHousekeeping.svelte";
  import InstallCommand from "#lib/components/hosts/detail/InstallCommand.svelte";
  import NetworkSection from "#lib/components/hosts/detail/NetworkSection.svelte";
  import SecretScope from "#lib/components/hosts/detail/SecretScope.svelte";
  import { hostEngines } from "#lib/api/hosts.ts";
  import { engineLabel } from "#lib/constants/engines.ts";
  import type { HostDetail } from "#lib/api/types.ts";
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

  // One attention list feeds the verdict sentence and "Needs attention".
  const approvals = insecureApprovalsQuery();
  const waiting = $derived(
    actionableRequests(approvals.data?.requests, now).some((r) => r.host_id === host?.id),
  );
  const items = $derived(host ? hostAttention(host, { pendingApproval: waiting, now }) : []);
  const verdict = $derived(
    hostDetailVerdict(items, approvals.data !== undefined ? "ok" : approvals.isError ? (accessDenied(approvals.error) ? "denied" : "error") : "pending"),
  );

  /** What the folded settings hold, in values, so the summary answers "how is it set up?". */
  function settingsSummary(h: HostDetail): string {
    const parts = [
      hostEngines(h).map(engineLabel).join(", ") || "No engine",
      h.secure ? "Trusted" : "Untrusted",
      h.allow_roaming_ips ? "Allows IP changes" : (h.ip4 ?? h.ip6 ?? null),
      h.vip ? "Priority host" : null,
    ];
    return parts.filter(Boolean).join(" · ");
  }
</script>

{#if detail.isLoading}
  <PageShell title="Host" width="narrow"><StateBlock state="loading" rows={5} /></PageShell>
{:else if detail.isError || !host || !detail.data}
  <PageShell title="Host" width="narrow">
    <StateBlock state="error" cause={detail.error} message={`Could not load this host: ${detail.error?.message ?? "not found"}`} onRetry={() => void detail.refetch()} />
    <a href={resolve("hosts")} class="inline-flex items-center text-body-sm underline">Back to all hosts</a>
  </PageShell>
{:else}
  <PageShell title={host.fqdn} monoTitle width="narrow" {verdict}>
    {#snippet actions()}
      <InstallCommand bind:this={installer} {id} fqdn={host.fqdn} curlInsecure={host.curl_insecure} {host} />
    {/snippet}
    {#snippet subheader()}<HostStatusStrip {host} {now} /><HostUpdateSteps update={host.cxx_update} host={host.fqdn} /><HostRemovalNotice {host} {id} {now} />{/snippet}

    <HostAttention {items} onInstall={() => void installer?.mint()} />
    <!-- Every setting is folded under one summary that names the values; a deep link inside opens it. -->
    {#key id}
      <SettingsDisclosure id="settings" title="Settings" summary={settingsSummary(host)} testId="host-settings">
        <div class="grid gap-x-10 gap-y-6 md:grid-cols-2">
          <EnginesSection {host} {id} />
          <AccessSection {host} {id} />
        </div>
        <NetworkSection {host} {id} overview={detail.data.overview} />
        <AgentInstructions {id} fqdn={host.fqdn} />
        <SecretScope {id} />
        <AdvancedSection data={detail.data} {id} />
        <RtkSettings hostId={id} engines={hostEngines(host)} />
        <HostHousekeeping hostId={id} engines={hostEngines(host)} />
      </SettingsDisclosure>
    {/key}
    <RenewHostKey {id} fqdn={host.fqdn} trusted={host.secure} onRenewed={(info) => void installer?.show(info)} />
    <DeleteHost {id} fqdn={host.fqdn} />
  </PageShell>
{/if}
