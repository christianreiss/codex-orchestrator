<script lang="ts">
  /**
   * One host: how it is, who works on it, how it is set up. The settings are rows that state their value
   * and open their editor in place; what can be done with the host is in the header.
   */
  import { page } from "$app/state";
  import { resolve } from "$app/paths";
  import { accessDenied } from "#lib/api/access-denied.ts";
  import { HOST_STATUS_PILL, hostDetailQuery, hostInstalled, hostLastSeen, hostLastSeenFallback, hostStatusKind, isInsecureWindowActive } from "#lib/api/hosts.ts";
  import { insecureApprovalsQuery } from "#lib/api/insecure.ts";
  import { actionableRequests } from "#lib/components/hosts/access-requests.ts";
  import DeleteHost from "#lib/components/hosts/detail/DeleteHost.svelte";
  import HostAccess from "#lib/components/hosts/detail/HostAccess.svelte";
  import HostActions from "#lib/components/hosts/detail/HostActions.svelte";
  import HostAgentSettings from "#lib/components/hosts/detail/HostAgentSettings.svelte";
  import HostAgentsHere from "#lib/components/hosts/detail/HostAgentsHere.svelte";
  import HostEngines from "#lib/components/hosts/detail/HostEngines.svelte";
  import HostFacts from "#lib/components/hosts/detail/HostFacts.svelte";
  import HostNeedsYou from "#lib/components/hosts/detail/HostNeedsYou.svelte";
  import HostNetwork from "#lib/components/hosts/detail/HostNetwork.svelte";
  import HostRemovalNotice from "#lib/components/hosts/detail/HostRemovalNotice.svelte";
  import HostUpkeep from "#lib/components/hosts/detail/HostUpkeep.svelte";
  import InstallCommand from "#lib/components/hosts/detail/InstallCommand.svelte";
  import RescueIdentity from "#lib/components/hosts/detail/RescueIdentity.svelte";
  import { hostAttention } from "#lib/components/hosts/hostAttention.ts";
  import HostUpdateSteps from "#lib/components/hosts/HostUpdateSteps.svelte";
  import InsecureCountdown from "#lib/components/hosts/InsecureCountdown.svelte";
  import { MoreOptions, PageShell, StateBlock, StatusDot, Timestamp } from "#lib/components/page/index.ts";
  import { setPageLabel } from "#lib/stores/page-label.ts";

  const id = $derived(page.params.id ?? "");
  const detail = $derived(hostDetailQuery(id));
  const host = $derived(detail.data?.host);
  const overview = $derived(detail.data?.overview);
  // The navigation names the host, not "Host #id".
  $effect(() => { if (host?.fqdn) return setPageLabel(page.url.pathname, host.fqdn); });

  // Online is evidence with an age, so the page looks at the clock, not only at the last answer.
  let now = $state(Date.now());
  $effect(() => {
    const timer = setInterval(() => (now = Date.now()), 1000);
    return () => clearInterval(timer);
  });

  let installer = $state<InstallCommand>();
  let deletion = $state<DeleteHost>();
  let rescue = $state<RescueIdentity>();

  const approvals = insecureApprovalsQuery();
  const waiting = $derived(actionableRequests(approvals.data?.requests, now).some((request) => request.host_id === host?.id));
  const items = $derived(host ? hostAttention(host, { pendingApproval: waiting, now }) : []);
  const kind = $derived(host ? hostStatusKind(host, now) : "offline");
  // The folded settings say what they hold that is not the usual; a link into them opens them.
  const exceptions = $derived(host ? [
    host.allow_roaming_ips && "allows IP changes", host.curl_insecure && "skips the TLS check",
    host.auto_update_override === false && "never updates", host.wrapper_canary && "gets new versions early", host.vip && "VIP host",
  ].filter(Boolean).join(", ") : "");
  let rare = $state(false);
  $effect(() => { if (["#host-network", "#host-upkeep", "#host-connection", "#host-housekeeping"].includes(page.url.hash)) rare = true; });
  const refused = $derived(accessDenied(detail.error) !== null);
  // A waiting request could go unsaid when it cannot be read; a role that may not read it gets no note.
  const requestsUnknown = $derived(approvals.isError && !approvals.data && !accessDenied(approvals.error));
</script>

{#if detail.isLoading}
  <PageShell title="Host"><StateBlock state="loading" rows={6} /></PageShell>
{:else if !host || !detail.data || refused}
  <PageShell title="Host">
    <StateBlock state="error" cause={detail.error} message={`Could not load this host: ${detail.error?.message ?? "not found"}`} onRetry={() => void detail.refetch()} />
    {#if !refused}<a href={resolve("hosts")} class="link self-start text-body pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:items-center">Back to all hosts</a>{/if}
  </PageShell>
{:else}
  <!-- Every part below belongs to this one host; another host gets fresh ones. -->
  {#key id}
    <PageShell title={host.fqdn} monoTitle inlineActions>
      {#snippet actions()}<HostActions {host} {id} onInstall={() => void installer?.mint()} onRescueIdentity={() => rescue?.show()} onRenew={() => installer?.renew()} onDelete={() => deletion?.ask()} />{/snippet}
      {#snippet status()}
        <StatusDot state={kind === "online" ? "on" : kind === "offline" ? "off" : "attention"} />
        <span class="fact-line">
          <span class="font-medium text-foreground" data-testid="host-state">{HOST_STATUS_PILL[kind].label}</span>
          {#if hostInstalled(host)}<span>last contact <Timestamp value={hostLastSeen(host)} fallback={hostLastSeenFallback(host).toLowerCase()} /></span>{/if}
          <span data-testid="host-access-state">{#if host.secure}Trusted{:else if isInsecureWindowActive(host)}<InsecureCountdown plain until={host.insecure_enabled_until} class="text-body" />{:else}Access closed{/if}</span>
        </span>
      {/snippet}

      <!-- What is loaded stays, and with it everything being typed below. -->
      {#if detail.isError}<StateBlock state="stale" cause={detail.error} message="Could not refresh this host" onRetry={() => void detail.refetch()} />{/if}
      <HostNeedsYou {items} onInstall={() => void installer?.mint()} />
      {#if requestsUnknown}<StateBlock state="error" cause={approvals.error} message="Could not check for access requests." onRetry={() => void approvals.refetch()} />{/if}
      <HostUpdateSteps update={host.cxx_update} host={host.fqdn} />
      <HostRemovalNotice {host} {id} {now} />

      <div class="@container">
        <div class="grid grid-cols-1 gap-x-12 gap-y-8 @4xl:grid-cols-[minmax(0,1fr)_18rem]">
          <div class="space-y-8 @4xl:col-start-1 @4xl:row-start-1 @4xl:row-span-2">
            <HostAgentsHere hostId={host.id} {now} />
            <HostEngines {host} {id} {overview} />
            <HostAccess {host} {id} />
            <HostAgentSettings {host} {id} {overview} />
            <!-- Kept while closed, so a draft in there survives. -->
            <MoreOptions label="Network, updates and limits" summary={exceptions} bind:open={rare} keep testId="host-more">
              <div class="space-y-8">
                <HostNetwork {host} {id} {overview} />
                <HostUpkeep {host} {id} {overview} />
              </div>
            </MoreOptions>
          </div>
          <aside class="@4xl:col-start-2 @4xl:row-start-1" aria-label="About this host"><HostFacts {host} /></aside>
        </div>
      </div>
    </PageShell>
    <InstallCommand bind:this={installer} {id} fqdn={host.fqdn} curlInsecure={host.curl_insecure} {host} />
    <DeleteHost bind:this={deletion} {id} fqdn={host.fqdn} />
    {#if host.rescue_media}<RescueIdentity bind:this={rescue} {id} fqdn={host.fqdn} onRenew={() => installer?.renew()} />{/if}
  {/key}
{/if}
