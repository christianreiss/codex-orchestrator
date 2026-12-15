<script lang="ts">
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import { base } from "#lib/utils/base-path.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { DangerIcon, WarningIcon } from "#lib/verdict/tone-icons.ts";
  import { insecureApprovalsPendingQuery } from "#lib/api/overview.ts";
  import { actionableRequests } from "#lib/components/hosts/access-requests.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { accessDenied, accessDeniedText } from "#lib/api/access-denied.ts";
  import Lock from "@lucide/svelte/icons/lock";

  /**
   * Alerting navigation row for hosts waiting on an insecure-window approval.
   * Rendered at the top of the desktop rail and the mobile menu sheet so the
   * alert is visible from every console page, not only the Overview. Renders
   * nothing while no approval is pending and the check succeeds. A refused read (403) is muted
   * "No access" without Retry (contract `rules.verdict`, INT-7). On the Overview it renders
   * nothing at all: Needs you names a request, a refusal and a failed check there, with the
   * page's one Retry.
   */
  type Props = {
    variant?: "rail" | "sheet";
    onnavigate?: () => void;
  };
  let { variant = "rail", onnavigate }: Props = $props();
  // On the Overview, Needs you lists the request with Allow and Deny in place (one fact, one place).
  const onOverview = $derived(page.url.pathname.replace(base, "") === "/dashboard");
  // Only for an operator who may answer a request (D-8): for anyone else it is no call to action.
  const canAnswer = $derived($authStore.can("hosts.activate_insecure"));

  const pending = insecureApprovalsPendingQuery();
  // Requests nobody waits on any more stay in the access box, but are no call to action.
  const pendingCount = $derived(actionableRequests(pending.data?.requests).length);
  const pendingError = $derived(pending.isError);
  const denial = $derived(pending.isError ? accessDenied(pending.error) : null);

  const rowClass = $derived(
    cn(
      "flex w-full items-center gap-2 rounded border text-left font-medium md:max-lg:justify-center md:max-lg:px-0 outline-hidden transition-colors focus-visible:ring-2 focus-visible:ring-ring",
      // The rail variant has the geometry of a navigation row (Sidebar `row`).
      variant === "sheet" ? "min-h-12 px-3 py-2 text-body" : "min-h-8 px-2 py-1.5 text-body-sm",
    ),
  );
</script>

{#if !canAnswer || onOverview}
  <!-- Nothing: a role that cannot answer gets no alert (D-8); on the Overview, Needs you says it once. -->
{:else if denial}
  <!-- A 403 does not change on retry: muted words, no Retry. -->
  <p class={cn(rowClass, "border-transparent font-normal text-muted-foreground")} role="status" title={accessDeniedText(denial.capability)} data-testid="access-alert-denied">
    <Lock class="h-4 w-4 shrink-0" aria-hidden="true" />
    <span class="min-w-0 break-words md:max-lg:sr-only">Access requests: no access</span>
  </p>
{:else if pendingError}
  <button
    type="button"
    class={cn(rowClass, "border-destructive/40 bg-destructive-muted text-destructive-muted-foreground hover:bg-destructive-muted/80")}
    onclick={() => pending.refetch()}
    title="Access requests could not be checked, so hosts asking for access may not be shown. Click to retry."
  >
    <DangerIcon class="h-4 w-4 shrink-0" />
    <span class="min-w-0 break-words md:max-lg:sr-only">Access check failed</span>
    <span class="ml-auto text-caption font-normal md:max-lg:hidden">Retry</span>
  </button>
{:else if pendingCount > 0}
  <a
    href={resolve("hosts?insecure=1")}
    class={cn(rowClass, "border-warning/30 bg-warning-muted text-warning-muted-foreground hover:bg-warning-muted/80")}
    aria-label={pendingCount === 1 ? "Access requests: 1 host is asking for access" : `Access requests: ${pendingCount} hosts are asking for access`}
    title="Review access requests"
    onclick={() => onnavigate?.()}
  >
    <WarningIcon class="h-4 w-4 shrink-0" />
    <span class="min-w-0 break-words md:max-lg:sr-only">Access requests</span>
    <span class="ml-auto grid h-5 min-w-5 place-items-center rounded-full bg-warning md:max-lg:hidden px-1.5 text-caption tabular-nums text-warning-foreground">{pendingCount}</span>
  </a>
{/if}
