<script lang="ts">
  /** The host's shared line to the server (the communicator): connected or not, and what it carries. */
  import { createQuery } from "@tanstack/svelte-query";
  import { api } from "#lib/api/client.ts";
  import { Fact, Facts, SettingsRow, Timestamp } from "#lib/components/page/index.ts";
  import { engineLabel } from "#lib/constants/engines.ts";
  import { communicatorUnsupported } from "../communicator-version";

  let { id, hostVersion = null }: { id: string; hostVersion?: string | null } = $props();
  interface Scope { scope: string; running: boolean; content_error: string; auth: { engine: string; account_id?: number; state: string; native_adoption: string; error?: string } }
  interface Connection { sync_scopes?: Scope[]; host_id: number; username: string; version: string; sessions: number; transport_leases?: number; managed_sessions?: number | null; requests: number; connected_at: string; synced_at: string | null }
  const query = createQuery(() => ({
    queryKey: ["communicators"],
    queryFn: () => api.get<{ enabled: boolean; connections: Connection[] }>("/admin/communicators"),
  }));
  const SIGN_IN: Record<string, string> = { pending: "Waiting for the first sync", checked: "Sign-in checked", server_confirmed: "Upload confirmed", locally_written: "Sign-in written", deferred: "Waiting for a local change", error: "Sync failed" };
  const connections = $derived((query.data?.connections ?? []).filter((c) => c.host_id === Number(id)));
  // Only a host whose reported cxx is older than the first communicator release has a reason to upgrade.
  const outdated = $derived(communicatorUnsupported(hostVersion));
  const value = $derived(query.isPending ? "Loading…" : !query.data ? "Not available" : !query.data.enabled ? "Off on the server" : connections.length === 0 ? "Not connected" : connections.length === 1 ? "Connected" : `${connections.length} users connected`);
</script>

<SettingsRow id="host-connection" testId="host-connection" label="Connection" description="One line to the server for every agent on this host." {value}
  error={query.error ? `Could not load connection status: ${query.error.message}` : null} onRetry={() => void query.refetch()} retryLabel="Retry connection status">
  {#if query.data}
    {#if !query.data.enabled}<p class="text-body-sm text-muted-foreground">The shared line is switched off on the server.</p>
    {:else if connections.length === 0}<p class="text-body-sm text-muted-foreground">It connects while an agent runs, or always with "Stay connected" under Remote starts.{#if outdated}{" "}This host reports cxx {hostVersion}; the line needs 0.9.71 or newer.{/if}</p>
    {:else}
      {#each connections as connection (connection.username)}
        <Facts label="Connection of {connection.username}">
          <Fact label="User">{connection.username}, cxx {connection.version}</Fact>
          <Fact label="Agents">{connection.managed_sessions == null ? "Native sessions unavailable" : `${connection.managed_sessions} native ${connection.managed_sessions === 1 ? "session" : "sessions"}`}, {connection.transport_leases ?? connection.sessions} transport leases</Fact>
          <Fact label="Connected"><Timestamp value={connection.connected_at} />, {connection.requests} requests</Fact>
          <Fact label="Last sync"><Timestamp value={connection.synced_at} fallback="Not yet" /></Fact>
          {#each connection.sync_scopes ?? [] as scope (scope.scope)}
            <Fact label={engineLabel(scope.auth.engine)}>
              {scope.running ? "Syncing" : (SIGN_IN[scope.auth.state] ?? "Waiting for sync")}{scope.auth.account_id ? `, account ${scope.auth.account_id}` : ""}{scope.auth.native_adoption === "pending" || scope.auth.native_adoption === "unconfirmed" ? "; the running agent has not picked it up yet" : ""}
              {#if scope.content_error || scope.auth.error}<p class="text-body-sm text-destructive">{scope.content_error || scope.auth.error}</p>{/if}
            </Fact>
          {/each}
        </Facts>
      {/each}
    {/if}
  {/if}
</SettingsRow>
