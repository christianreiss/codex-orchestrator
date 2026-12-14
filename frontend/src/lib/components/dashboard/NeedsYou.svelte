<script lang="ts">
  /**
   * The Overview's "Needs you" list (see needs-you.ts for what is counted).
   * Every query here is one the owning page or the shell already runs, under
   * the same key, so this adds no polling and no event listener of its own:
   * the shared live-update invalidations keep it current.
   */
  import { resolve } from "$app/paths";
  import { createQuery } from "@tanstack/svelte-query";
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  import CircleCheck from "@lucide/svelte/icons/circle-check";
  import Info from "@lucide/svelte/icons/info";
  import TriangleAlert from "@lucide/svelte/icons/triangle-alert";
  import { Section, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { insecureApprovalsPendingQuery } from "#lib/api/overview.ts";
  import { insecureSummaryQuery } from "#lib/api/insecure.ts";
  import { agentSessionsQueryOptions, type AgentSessionsResponse } from "#lib/api/agentSessions.ts";
  import { accountsQuery } from "#lib/api/accounts.ts";
  import { quotaStopsQuery } from "#lib/api/quota-stops.ts";
  import { createRunnerStateQuery } from "#lib/api/runner.ts";
  import { accessSignal, accountsSignal, agentsSignal, resetsSignal, runnerSignal } from "./needs-you-signals";
  import { needsYou, type NeedsYouId, type Source } from "./needs-you";
  import { cn } from "#lib/utils/cn.ts";
  import { ApiError } from "#lib/api/client.ts";

  const auth = $derived($authStore);
  const fleet = useFleetEngines();

  const canReadHosts = $derived(auth.can("hosts.read"));
  const canReadAgents = $derived(auth.can("agent_portal.read"));
  const canReadStops = $derived(auth.can("agent_messaging.read"));

  // Same keys as the rail alert, top bar, Agents, Accounts and Runner views.
  const approvals = insecureApprovalsPendingQuery();
  const access = insecureSummaryQuery();
  const accounts = accountsQuery();
  const runner = createRunnerStateQuery();
  // Same key as the Accounts section; quota.stops.changed keeps it current.
  const stops = quotaStopsQuery(() => canReadStops);
  const sessions = createQuery<AgentSessionsResponse>(
    () => ({ ...agentSessionsQueryOptions(), enabled: canReadAgents }),
  );

  type Readable<D> = { isPending: boolean; isError: boolean; error?: unknown; data: D | undefined };
  function read<D, T>(allowed: boolean, query: Readable<D>, pick: (data: D) => T): Source<T> {
    if (!allowed) return { status: "hidden" };
    if (query.isError && query.error instanceof ApiError && query.error.status === 403) return { status: "denied" };
    if (query.isError) return { status: "error" };
    if (query.data === undefined) return { status: "pending" };
    return { status: "ok", value: pick(query.data) };
  }

  const list = $derived(
    needsYou({
      approvals: read(canReadHosts, approvals, (data) => data.requests?.length ?? 0),
      agents: sessions.data?.enabled === false
        ? { status: "hidden" }
        : read(canReadAgents, sessions, (data) => agentsSignal(data.sessions ?? [])),
      access: read(canReadHosts, access, (data) => accessSignal(data.hosts ?? [], data.fleet_window)),
      runner: read(auth.can("admin.read"), runner, (data) => runnerSignal(data.runner, $fleet.enabled)),
      accounts: read(auth.can("auth.read_metadata"), accounts, (data) => accountsSignal(data.accounts ?? [], $fleet.isEnabled, auth.can("auth.login"))),
      resets: read(auth.can("auth.read_metadata"), accounts, (data) => resetsSignal(data.accounts ?? [], $fleet.isEnabled)),
      stops: read(canReadStops, stops, (data) => data.actionable_count ?? data.open_count ?? 0),
    }),
  );

  const failedText = $derived(new Intl.ListFormat("en", { type: "conjunction" }).format(list.failed.map((entry) => entry.label)));
  const deniedText = $derived(new Intl.ListFormat("en", { type: "conjunction" }).format(list.denied.map((entry) => entry.label)));

  function retry(): void {
    const refetch: Record<NeedsYouId, () => unknown> = {
      approvals: () => approvals.refetch(),
      agents: () => sessions.refetch(),
      access: () => access.refetch(),
      runner: () => runner.refetch(),
      accounts: () => accounts.refetch(),
      resets: () => accounts.refetch(),
      stops: () => stops.refetch(),
    };
    for (const entry of list.failed) void refetch[entry.id]();
  }
</script>

<Section title="Needs you">
  {#if list.rows.length}
    <ul class="divide-y rounded-md border" aria-label="Waiting on you">
      {#each list.rows as row (row.id)}
        <li>
          <a
            href={resolve(row.href.slice(1))}
            class="flex items-center gap-3 px-3 py-2.5 text-body outline-hidden transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            data-tone={row.tone}
          >
            {#if row.tone === "info"}
              <Info class="h-4 w-4 shrink-0 text-info" aria-hidden="true" />
            {:else}
              <TriangleAlert class={cn("h-4 w-4 shrink-0", row.tone === "danger" ? "text-destructive" : "text-warning")} aria-hidden="true" />
            {/if}
            <span class="min-w-0 flex-1">
              <span class="block">{row.text}{#if row.until}, {#if row.untilLead}{row.untilLead}{" "}{/if}<Timestamp value={row.until} compact live />{/if}</span>
              {#if row.detail}<span class="block text-body-sm text-muted-foreground">{row.detail}</span>{/if}
            </span>
            <ChevronRight class="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          </a>
        </li>
      {/each}
    </ul>
  {/if}
  {#if list.denied.length}
    <p class={cn("text-body-sm text-muted-foreground", list.rows.length && "mt-2")} data-testid="needs-you-denied">
      No access to {deniedText}, so anything waiting there is not listed here.
    </p>
  {/if}
  {#if list.failed.length}
    <p class={cn("flex flex-wrap items-center gap-2 text-body-sm text-warning", list.rows.length && "mt-2")} role="alert">
      Could not check {failedText}, so something waiting there may not be listed.
      <Button size="sm" variant="outline" onclick={retry}>Retry</Button>
    </p>
  {:else if list.calm}
    <p class="flex items-center gap-2 text-body text-muted-foreground"><CircleCheck class="h-4 w-4 text-success" aria-hidden="true" /> Nothing needs you right now.</p>
  {:else if list.pending && !list.rows.length}
    <p class="text-body-sm text-muted-foreground">Checking what needs you…</p>
  {/if}
</Section>
