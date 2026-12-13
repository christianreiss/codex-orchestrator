<script lang="ts">
  import { page } from "$app/state";
  import { resolve } from "$app/paths";
  import { PageShell, StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import { hostDetailQuery, hostLastSeen, hostStatusKind } from "#lib/api/hosts.ts";
  import StatusPill from "#lib/components/hosts/StatusPill.svelte";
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
  const STATUS = {
    online: { tone: "online", label: "Online" },
    offline: { tone: "offline", label: "Offline" },
    "auth-missing": { tone: "warning", label: "Auth missing" },
  } as const;
</script>

{#if detail.isLoading}
  <PageShell title="Host" width="narrow"><StateBlock state="loading" rows={5} /></PageShell>
{:else if detail.isError || !host || !detail.data}
  <PageShell title="Host" width="narrow">
    <StateBlock state="error" cause={detail.error} message={`Could not load this host: ${detail.error?.message ?? "not found"}`} onRetry={() => void detail.refetch()} />
    <a href={resolve("hosts")} class="text-body-sm underline">Back to all hosts</a>
  </PageShell>
{:else}
  {@const status = STATUS[hostStatusKind(host, now)]}
  <PageShell title={host.fqdn} monoTitle width="narrow">
    {#snippet actions()}
      <InstallCommand bind:this={installer} {id} fqdn={host.fqdn} curlInsecure={host.curl_insecure} {host} />
    {/snippet}
    {#snippet subheader()}
      <div class="flex flex-wrap items-center gap-x-4 gap-y-1 text-body-sm text-muted-foreground">
        <StatusPill tone={status.tone} label={status.label} />
        <span>Last contact <Timestamp value={hostLastSeen(host)} fallback="never" /></span>
        <CopyButton value={host.fqdn} label="Copy FQDN" copiedLabel="Copied" variant="ghost" size="sm" toastMessage="FQDN copied" />
      </div>
    {/snippet}

    <HostAttention data={detail.data} {id} onInstall={() => void installer?.mint()} />
    <div class="grid gap-x-10 gap-y-6 md:grid-cols-2">
      <EnginesSection {host} {id} />
      <AccessSection {host} {id} />
    </div>
    <NetworkSection {host} {id} />
    {#key id}<AgentInstructions {id} fqdn={host.fqdn} />{/key}
    {#key id}<SecretScope {id} />{/key}
    <AdvancedSection data={detail.data} {id} />
    {#key id}<RtkSettings hostId={id} engines={hostEngines(host)} />{/key}
    <DeleteHost {id} fqdn={host.fqdn} />
  </PageShell>
{/if}
