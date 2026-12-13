<script lang="ts">
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import { api } from "#lib/api/client.ts";
  import { connectorConnections } from "#lib/api/connectors.ts";
  import { Section, StateBlock } from "#lib/components/page/index.ts";
  import Timestamp from "#lib/components/page/Timestamp.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  /** The account's authorized chat app connections, each revocable. */
  const connections = connectorConnections(),
    client = useQueryClient();
  const revoke = createMutation(() => ({
    mutationFn: (id: string) =>
      api.delete(`/admin/connectors/connections/${id}`),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["connectors"] });
      toast.success("Connection revoked");
    },
    onError: (e: Error) => {
      toast.error(e.message);
    },
  }));
</script>

<Section
  title="Connections"
  description="Revoke access here immediately. Enabling a disabled connector does not restore revoked grants."
>
  {#if connections.error}<StateBlock state={connections.data ? "stale" : "error"} cause={connections.error} message={`Could not load connections: ${connections.error.message}.`} onRetry={() => void connections.refetch()} busy={connections.isFetching} retryLabel="Retry connections" />{/if}
  {#if !connections.data}{#if !connections.error}<StateBlock state="loading" rows={2} message="Loading connections" />{/if}{:else if !connections.data.connections.length}<StateBlock state="empty" message="No authorized connections yet" description="A chat app appears here once someone authorizes it." />{:else}
    <ul class="divide-y">
      {#each connections.data.connections as connection}<li
          class="flex flex-wrap items-center justify-between gap-3 py-3"
        >
          <div>
            <strong>{connection.provider}</strong>
            <p class="break-all text-body-sm">
              {connection.id} · {connection.operations.length} tools · user
              {connection.userId}<br />{#if connection.last_call_at}Last
                successful tool call: <Timestamp
                  value={connection.last_call_at}
                />{:else}Authorized; no successful tool call recorded yet.{/if}
            </p>
          </div>
          <Button
            variant="outline"
            disabled={revoke.isPending}
            onclick={() => revoke.mutate(connection.id)}>Revoke</Button
          >
          {#if revoke.error && revoke.variables === connection.id}<p class="basis-full text-body-sm text-destructive" role="alert">
              Revocation failed: {revoke.error.message}. Access may still be
              active; retry.
            </p>{/if}
        </li>{/each}
    </ul>
  {/if}
</Section>
