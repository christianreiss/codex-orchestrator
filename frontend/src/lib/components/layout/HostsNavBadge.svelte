<script lang="ts">
  /**
   * The Hosts entry's call to action: hosts asking for access right now (hosts/access-requests.ts, the
   * rule every console count of them uses). Zero for a role that cannot answer (operator decision D-8)
   * and while the read is pending or failed; a failed check is a line of ShellStatus.
   */
  import { insecureApprovalsPendingQuery } from "#lib/api/overview.ts";
  import { actionableRequests } from "#lib/components/hosts/access-requests.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import NavCount from "./NavCount.svelte";

  let { variant = "rail" }: { variant?: "rail" | "tab" } = $props();

  const pending = insecureApprovalsPendingQuery();
  const count = $derived($authStore.can("hosts.activate_insecure") ? actionableRequests(pending.data?.requests).length : 0);
</script>

<NavCount {count} {variant} testId="hosts" label={count === 1 ? "1 host is asking for access" : `${count} hosts are asking for access`} />
