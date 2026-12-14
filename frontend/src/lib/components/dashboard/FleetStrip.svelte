<script lang="ts">
  /**
   * The Overview's activity strip (Direction B, after quota): hosts online, live agents working,
   * accounts usable and the credential check, as one inline `StatStrip`. What needs the operator
   * is said once, in the verdict sentence and Needs you; the strip only counts, in ink, and links
   * each figure to its owner.
   *
   * A signal this operator may not read is left out (and not requested), a pending one shows a
   * placeholder, a failed one "—" with one line naming it and Retry, a refused one "No access"
   * with the capability, without Retry (INT-7); a stale one says it is the last known value.
   * Every query is one the owning page or Needs you already runs, under the same key.
   */
  import { resolve } from "$app/paths";
  import { createQuery } from "@tanstack/svelte-query";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { InfoIcon, WarningIcon } from "#lib/verdict/tone-icons.ts";
  import { StatStrip, type Stat } from "#lib/components/page/index.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { accessDenied, type AccessDenial } from "#lib/api/access-denied.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { hostsListQueryOptions, hostStatusKind } from "#lib/api/hosts.ts";
  import type { HostsListResponse } from "#lib/api/types.ts";
  import { agentSessionsQueryOptions, type AgentSessionsResponse } from "#lib/api/agentSessions.ts";
  import { accountsQuery } from "#lib/api/accounts.ts";
  import { createRunnerStateQuery } from "#lib/api/runner.ts";
  import { enginePools } from "#lib/components/accounts/account-state.ts";
  import { accountCounts, agentCounts, credentialFigure, runnerSummary } from "./overview";

  type Props = {
    /** Reads whose failure another region of the page already names with its Retry: the strip shows "—" for them and no second line. */
    namedElsewhere?: ReadonlyArray<"hosts" | "agents" | "accounts" | "runner">;
  };
  let { namedElsewhere = [] }: Props = $props();

  const auth = $derived($authStore);
  const fleet = useFleetEngines();
  const canHosts = $derived(auth.can("hosts.read"));
  const canAgents = $derived(auth.can("agent_portal.read"));
  const canAccounts = $derived(auth.can("auth.read_metadata"));
  const canRunner = $derived(auth.can("admin.read"));

  const hosts = createQuery<HostsListResponse>(() => ({ ...hostsListQueryOptions(), enabled: canHosts }));
  const accounts = accountsQuery();
  const runner = createRunnerStateQuery();
  const sessions = createQuery<AgentSessionsResponse>(() => ({ ...agentSessionsQueryOptions(), enabled: canAgents }));

  let now = $state(Date.now());
  $effect(() => {
    const timer = setInterval(() => { now = Date.now(); }, 30_000);
    return () => clearInterval(timer);
  });

  type Readable<D> = { isPending: boolean; isError: boolean; error?: unknown; data: D | undefined; refetch: () => unknown };
  type Problem = { id: string; what: string; denied: AccessDenial | null; stale: boolean; retry: () => unknown };

  /** One strip item from a query: its state first, the figure only once there is data. */
  function item<D>(query: Readable<D>, base: Omit<Stat, "label">, label: string, pick: (data: D) => Partial<Stat>): Stat {
    if (query.data !== undefined) return { ...base, label, ...pick(query.data) };
    if (!query.isError) return { ...base, label, state: "pending" };
    return { ...base, label, state: accessDenied(query.error) ? "denied" : "error" };
  }
  function problem<D>(id: string, what: string, query: Readable<D>): Problem | null {
    if (!query.isError) return null;
    return { id, what, denied: accessDenied(query.error), stale: query.data !== undefined, retry: query.refetch };
  }

  const RUNNER_WORD = { unconfigured: "Not configured", unavailable: "Unavailable", none: "No status reported" } as const;

  const items = $derived.by<Stat[]>(() => {
    const list: Stat[] = [];
    if (canHosts) list.push(item(hosts, { href: resolve("hosts"), testId: "health-hosts" }, "hosts online", (data) => {
      const all = data.hosts ?? [];
      if (!all.length) return { word: "No hosts registered", label: "hosts" };
      return { value: `${all.filter((host) => hostStatusKind(host, now) === "online").length} of ${all.length}` };
    }));
    if (canAgents) list.push(item(sessions, { href: resolve("agents"), testId: "health-agents" }, "live agents working", (data) => {
      if (data.enabled === false) return { word: "Agent sessions are off", label: "agents", href: resolve("settings#agent-sessions") };
      const counts = agentCounts(data.sessions ?? [], now);
      return counts.live ? { value: `${counts.working} of ${counts.live}` } : { word: "None live", label: "agents" };
    }));
    if (canAccounts) list.push(item(accounts, { href: resolve("accounts"), testId: "health-accounts" }, $fleet.known ? "accounts usable" : "stored accounts usable", (data) => {
      const counts = accountCounts(enginePools((data.accounts ?? []).filter((account) => $fleet.isEnabled(account.engine))));
      return counts.total ? { value: `${counts.usable} of ${counts.total}` } : { word: "No accounts", label: "for switched-on engines" };
    }));
    if (canRunner) list.push(item(runner, { href: $fleet.known && !$fleet.enabled.length ? resolve("engines") : "#runner", testId: "health-runner" }, "engines pass the credential check", (data) => {
      const r = runnerSummary(data.runner ?? null, $fleet.enabled);
      if (r.state !== "ready") return { word: RUNNER_WORD[r.state], label: "credential check", tone: r.state === "unavailable" ? "danger" : r.state === "unconfigured" ? "warning" : "default" };
      // Only checked engines are counted; the rest are named, never folded into the figure (C-1).
      const figure = credentialFigure(r);
      if (figure.word) return { word: figure.word, label: figure.label };
      // No verdict without its proof's age (FR-07); a verdict without a recorded time says so.
      return { value: figure.value, label: figure.label, since: { lead: "checked", at: r.checkedAt, none: "time not recorded" } };
    }));
    return list;
  });
  const failures = $derived([
    canHosts ? problem("hosts", "hosts", hosts) : null,
    canAgents ? problem("agents", "agent sessions", sessions) : null,
    canAccounts ? problem("accounts", "accounts", accounts) : null,
    canRunner ? problem("runner", "the credential check", runner) : null,
  ].filter((entry): entry is Problem => entry !== null && !namedElsewhere.includes(entry.id as never)));
</script>

{#if items.length}
  <StatStrip {items} label="Fleet at a glance" testId="fleet-health" />
  {#each failures as failure (failure.id)}
    {#if failure.denied}
      <!-- A 403 does not change on retry: "No access", with what is missing, and no Retry (INT-7). -->
      <p class="mt-2 text-body-sm text-muted-foreground" role="status" data-testid="fleet-problem-{failure.id}">No access to {failure.what}: {failure.denied.capability ? `needs ${failure.denied.capability}` : "your role does not allow this"}.</p>
    {:else if failure.stale}
      <!-- The last known figure stays and the next refresh repairs it: polite and muted, like the stale quota pace (C-8). -->
      <p class="mt-2 flex flex-wrap items-center gap-2 text-body-sm text-muted-foreground" role="status" data-testid="fleet-problem-{failure.id}">
        <InfoIcon class="h-4 w-4 shrink-0" aria-hidden="true" data-glyph="info" />
        Last known; {failure.what} did not refresh.
        <Button size="sm" variant="outline" onclick={() => failure.retry()}>Retry</Button>
      </p>
    {:else}
      <p class="mt-2 flex flex-wrap items-center gap-2 text-body-sm text-warning" role="alert" data-testid="fleet-problem-{failure.id}">
        <WarningIcon class="h-4 w-4 shrink-0" aria-hidden="true" data-glyph="warning" />
        Could not load {failure.what}.
        <Button size="sm" variant="outline" onclick={() => failure.retry()}>Retry</Button>
      </p>
    {/if}
  {/each}
{/if}
