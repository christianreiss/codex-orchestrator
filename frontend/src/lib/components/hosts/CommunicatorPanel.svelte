<script lang="ts">
  import { formatDateTime } from "#lib/utils/format.ts";
  import StateBlock from "#lib/components/page/StateBlock.svelte";
  import { engineLabel } from "#lib/constants/engines.ts";
  import { createQuery } from '@tanstack/svelte-query';
  import { api } from '#lib/api/client.ts';
  import { communicatorUnsupported } from './communicator-version';
  let { id, hostVersion = null }: { id: string | number; hostVersion?: string | null } = $props();
  interface Scope { scope: string; running: boolean; content_error: string; auth: {engine: string; account_id?: number; state: string; native_adoption: string; error?: string; updated_at?: string} }
  interface Connection { sync_scopes?: Scope[]; host_id: number; username: string; version: string; sessions: number; transport_leases?: number; managed_sessions?: number | null; requests: number; connected_at: string; synced_at: string | null }
  const query = createQuery(() => ({
    queryKey: ['communicators'],
    queryFn: () => api.get<{ enabled: boolean; connections: Connection[] }>('/admin/communicators'),

  }));
  const authLabels: Record<string, string> = {pending:'Waiting for first sync', checked:'Credentials checked', server_confirmed:'Upload confirmed', locally_written:'Credentials written locally', deferred:'Waiting for local credential change', error:'Sync needs attention'};
  // Only a host whose reported cxx is older than the first communicator release has a reason to upgrade.
  const outdated = $derived(communicatorUnsupported(hostVersion));
  const connections = $derived((query.data?.connections ?? []).filter(c => c.host_id === Number(id)));
</script>
<section class="space-y-2" aria-labelledby="communicator-heading">
  <h3 id="communicator-heading" class="text-h2">Connection <span class="text-body-sm font-normal text-muted-foreground">CoCo communicator</span></h3>
  <p class="text-body-sm text-muted-foreground">Shares one server connection across this user's agent sessions. Coordinates live content and credential updates without restarting native sessions. An enabled host daemon keeps it running.</p>
  {#if query.error}<StateBlock state="error" cause={query.error} message={`Could not load connection status: ${query.error.message}`} onRetry={() => void query.refetch()} retryLabel="Retry connection status" />
  {:else if query.isPending}<StateBlock state="loading" rows={2} message="Loading connection status" />
  {:else if !query.data?.enabled}<StateBlock state="disabled" message="Shared transport is off" description="Shared transport is disabled on the server." />
  {:else if connections.length === 0}<p class="text-body text-muted-foreground">Not connected right now. It connects while an agent session runs, or always when "Keep communicator running" is on.{#if outdated} This host reports cxx {hostVersion}; the communicator needs 0.9.71 or newer.{/if}</p>
  {:else}
    {#each connections as connection}
      <div class="text-body"><strong>{connection.username}</strong> · cxx {connection.version} · {connection.managed_sessions == null ? 'Native sessions unavailable' : `${connection.managed_sessions} observed native sessions`} · {connection.transport_leases ?? connection.sessions} transport leases · {connection.requests} requests
        <p class="text-body-sm text-muted-foreground">Connected {formatDateTime(connection.connected_at)} · Last sync: {connection.synced_at ? formatDateTime(connection.synced_at) : 'Pending'}</p>
        {#each connection.sync_scopes ?? [] as scope (scope.scope)}
          <p class="mt-1 text-body-sm text-muted-foreground">
            {engineLabel(scope.auth.engine)}{scope.auth.account_id ? ` · Account ${scope.auth.account_id}` : ''} · {scope.running ? 'Synchronizing' : (authLabels[scope.auth.state] ?? 'Waiting for sync')}
            {#if scope.auth.native_adoption === 'pending' || scope.auth.native_adoption === 'unconfirmed'} · Written locally; native process has not confirmed adoption{/if}
          </p>
          {#if scope.content_error || scope.auth.error}<p class="text-body-sm text-destructive">{scope.content_error || scope.auth.error}</p>{/if}
        {/each}
      </div>
    {/each}
  {/if}
</section>
