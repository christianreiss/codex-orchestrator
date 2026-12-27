<script lang="ts">
  import { onMount } from "svelte";
  import { page } from "$app/state";
  import { goto } from "$app/navigation";
  import { PageShell, Toolbar } from "#lib/components/page/index.ts";
  import { hostsVerdict } from "#lib/components/hosts/hosts-verdict.ts";
  import { accessDenied } from "#lib/api/access-denied.ts";
  import { hostsListQuery } from "#lib/api/hosts.ts";
  import { insecureApprovalsQuery } from "#lib/api/insecure.ts";
  import { HostsListState } from "#lib/components/hosts/hostsListState.svelte.ts";
  import HostsTable from "#lib/components/hosts/HostsTable.svelte";
  import HostsFilters from "#lib/components/hosts/HostsFilters.svelte";
  import HostsActions from "#lib/components/hosts/HostsActions.svelte";
  import NewHostSheet from "#lib/components/hosts/NewHostSheet.svelte";
  import QuickVmDialog from "#lib/components/hosts/QuickVmDialog.svelte";
  import { loadFailure } from "#lib/api/access-denied.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { actionableRequests } from "#lib/components/hosts/access-requests.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";

  const hosts = hostsListQuery();
  const approvals = insecureApprovalsQuery();

  // A request is actionable while it is pending, unexpired and its host is still polling.
  const waiting = $derived(
    new Set(
      actionableRequests(approvals.data?.requests).map((r) => r.host_id),
    ),
  );
  const fleet = useFleetEngines();
  const list = new HostsListState(
    () => hosts.data?.hosts ?? [],
    () => waiting,
    () => $fleet.enabled,
  );

  /** Nothing to search or filter, and the empty list itself says so and offers the first host. */
  const nothingYet = $derived(hosts.data !== undefined && list.all.length === 0);

  // One sentence in place of the count strip (VRD-1), from the same counts as the groups below.
  const verdict = $derived(
    hosts.data !== undefined
      ? hostsVerdict({ status: "ok", counts: list.counts })
      : hosts.isError
        ? hostsVerdict({ status: accessDenied(hosts.error) ? "denied" : "error" })
        : hostsVerdict({ status: "pending" }),
  );

  // --- sheets and dialogs -------------------------------------------------
  let addOpen = $state(false);
  let quickOpen = $state(false);

  function reviewAccess(): void {
    window.dispatchEvent(new CustomEvent("codex:open-insecure-approvals"));
  }

  function dropParams(...keys: string[]): void {
    const url = new URL(page.url.href);
    if (!keys.some((key) => url.searchParams.has(key))) return;
    keys.forEach((key) => url.searchParams.delete(key));
    void goto(url, { replace: true, reset: false });
  }

  // Deep links: ?add=1 (and the older ?dialog=new-host), ?dialog=quick-vm.
  // ?insecure=1 belongs to InsecureApprovalsAutoPopup, which owns that panel.
  $effect(() => {
    const params = page.url.searchParams;
    // A link opens only what this role may do; the other is dropped like any spent parameter.
    if ((params.get("add") === "1" || params.get("dialog") === "new-host") && $authStore.can("hosts.security_transition")) addOpen = true;
    if (params.get("dialog") === "quick-vm" && $authStore.can("hosts.manage")) quickOpen = true;
  });

  onMount(() => {
    const openAdd = () => { if ($authStore.can("hosts.security_transition")) addOpen = true; };
    const openQuick = () => { if ($authStore.can("hosts.manage")) quickOpen = true; };
    window.addEventListener("codex:open-new-host", openAdd);
    window.addEventListener("codex:open-quick-vm", openQuick);
    return () => {
      window.removeEventListener("codex:open-new-host", openAdd);
      window.removeEventListener("codex:open-quick-vm", openQuick);
    };
  });
</script>

<PageShell title="Hosts" verdict={nothingYet ? null : verdict} width="wide" inlineActions>
  {#snippet actions()}
    <HostsActions first={nothingYet} onAdd={() => (addOpen = true)} onQuickVm={() => (quickOpen = true)} onReviewAccess={reviewAccess} />
  {/snippet}

  {#if hosts.isPending || list.all.length > 0 || list.filtered}
    <Toolbar bind:search={list.search} searchPlaceholder="Search hosts" count={list.filtered ? `${list.rows.length} of ${list.counts.total}` : undefined}>
      {#snippet filters()}<HostsFilters state={list} loaded={hosts.data !== undefined} />{/snippet}
    </Toolbar>
  {/if}

  <HostsTable
    state={list}
    loading={hosts.isLoading}
    error={hosts.isError ? loadFailure(hosts.error, "Could not load hosts") : null}
    onRetry={() => void hosts.refetch()}
    onAdd={() => (addOpen = true)}
    onReviewAccess={reviewAccess}
  />
</PageShell>

<NewHostSheet bind:open={addOpen} onOpenChange={(o) => { addOpen = o; if (!o) dropParams("add", "dialog"); }} />
<QuickVmDialog bind:open={quickOpen} onOpenChange={(o) => { quickOpen = o; if (!o) dropParams("dialog"); }} />
