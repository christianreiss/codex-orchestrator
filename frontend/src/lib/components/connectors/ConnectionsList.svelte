<script lang="ts">
  /** The chat apps that have access: whose, when it was last used, and in the opened row exactly what it may do. */
  import { createMutation, useQueryClient, type CreateQueryResult } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import Unplug from "@lucide/svelte/icons/unplug";
  import { api } from "#lib/api/client.ts";
  import type { Config, Connection } from "#lib/api/connectors.ts";
  import { createUsersQuery } from "#lib/api/users.ts";
  import { Fact, Facts, IconAction, SettingsGroup, SettingsRow, StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { personName } from "#lib/components/users/roles.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { plural } from "#lib/verdict/verdict.ts";
  import { appName, chatApp, partValue } from "./connector-model.ts";

  let { connections, c }: { connections: CreateQueryResult<{ connections: Connection[] }, Error>; c: Config } = $props();
  const client = useQueryClient();
  const users = createUsersQuery();
  const list = $derived(connections.data?.connections ?? []);
  const mine = (connection: Connection) => connection.userId === $authStore.user?.id;
  const who = (connection: Connection) => {
    const person = users.data?.find((user) => user.id === connection.userId);
    return mine(connection) ? "You" : person ? personName(person) : `User ${connection.userId}`;
  };
  const hostNames = (connection: Connection) => connection.scope.hosts.map((id) => c.hosts.find((host) => host.id === id)?.name ?? `Host ${id}`);

  let target = $state<Connection | null>(null);
  let open = $state(false);
  const revoke = createMutation(() => ({
    mutationFn: (id: string) => api.delete(`/admin/connectors/connections/${id}`),
    onSettled: () => { open = false; },
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["connectors"] });
      toast.success(`${target ? appName(target.provider) : "The app"} disconnected`);
    },
  }));
</script>

{#snippet used(connection: Connection)}{#if connection.last_call_at}Used <Timestamp value={connection.last_call_at} />{:else}Never used{/if}{/snippet}

{#if connections.error && connections.data}
  <StateBlock state="stale" cause={connections.error} message={`Could not refresh the connected apps: ${connections.error.message}.`} description="Showing the last ones loaded." onRetry={() => void connections.refetch()} busy={connections.isFetching} retryLabel="Retry connections" />
{/if}
{#if list.length || !connections.data}
  <SettingsGroup
    title="Connected apps"
    loading={connections.isPending ? "Loading connected apps" : false}
    rows={2}
    failed={connections.error && !connections.data ? { message: `Could not load the connected apps: ${connections.error.message}`, cause: connections.error, onRetry: () => void connections.refetch(), retryLabel: "Retry connections" } : null}
  >
    {#each list as connection (connection.id)}
      {@const name = appName(connection.provider)}
      <SettingsRow
        engine={chatApp(connection.provider)?.engine} label={name} expandable
        error={revoke.error && revoke.variables === connection.id ? `Could not disconnect ${name}: ${revoke.error.message}. It may still have access.` : null}
        onRetry={() => revoke.mutate(connection.id)}
      >
        {#snippet note()}
          <p class="text-body-sm text-muted-foreground">{who(connection)} · {plural(connection.operations.length, "tool", "tools")}<span class="sm:hidden">{" · "}{@render used(connection)}</span></p>
        {/snippet}
        {#snippet control()}
          <span class="row-actions"><IconAction label="Disconnect {name}" size="sm" disabled={revoke.isPending} onclick={() => { target = connection; open = true; }}><Unplug aria-hidden="true" /></IconAction></span>
          <span class="text-body-sm text-muted-foreground max-sm:hidden">{@render used(connection)}</span>
        {/snippet}
        <Facts label="What {name} may do">
          <Fact label="Hosts and agents"><span class="block">{partValue("hosts", connection.scope)}</span>{#if connection.scope.hosts.length}<span class="block text-body-sm text-muted-foreground">{hostNames(connection).join(", ")}</span>{/if}</Fact>
          <Fact label="Projects"><span class="block">{partValue("projects", connection.scope)}</span>{#if connection.scope.projects.length}<span class="block text-body-sm text-muted-foreground">{connection.scope.projects.join(", ")}</span>{/if}</Fact>
          <Fact label="Shared fleet data" value={partValue("shared", connection.scope)} />
          <Fact label="Tools"><span class="font-mono text-body-sm">{connection.operations.join(", ") || "None"}</span></Fact>
          <Fact label="Connected"><Timestamp value={connection.createdAt} /></Fact>
          <Fact label="ID" value={connection.id} mono />
        </Facts>
      </SettingsRow>
    {/each}
  </SettingsGroup>
{/if}

<ConfirmDialog
  bind:open
  title={target ? `Disconnect ${appName(target.provider)}?` : "Disconnect this app?"}
  description={target ? `${mine(target) ? "It" : `The ${appName(target.provider)} of ${who(target)}`} loses access at once and has to be connected again to get it back.${target.scope.sensitive.includes("delegate") ? " Work it already gave to an agent goes on." : ""}` : ""}
  confirmLabel="Disconnect"
  busyLabel="Disconnecting…"
  destructive
  busy={revoke.isPending}
  onConfirm={() => { if (target) revoke.mutate(target.id); }}
/>
