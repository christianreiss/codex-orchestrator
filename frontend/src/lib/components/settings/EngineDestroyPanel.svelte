<script lang="ts">
  /**
   * Removing a switched-off engine from every host. While a request is open, each host's steps move as
   * the host reports them (`engine.state.changed` re-reads this); then the accounts stored on the
   * server can go too. Nothing of this can be undone.
   */
  import { untrack } from "svelte";
  import { engineDestroyMutation, engineDestroyQuery } from "#lib/api/settings.ts";
  import { HostName, LiveSteps, MoreOptions, rowReport, SettingsGroup, SettingsRow, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { ENGINE_META, type Engine } from "#lib/constants/engines.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { destroyGroups, destroyHostSteps, destroySummary, purgeSummary, type DestroyHost, type PurgeResult } from "./engine-destroy-steps.ts";

  let { engine }: { engine: Engine } = $props();
  // Mounted once per engine; it never changes engine in place.
  const which = untrack(() => engine);
  const label = ENGINE_META[which].label;
  const query = engineDestroyQuery(which);
  const mutation = engineDestroyMutation({ onSuccess: () => { ask = null; } });

  /** The question on screen. */
  let ask = $state<"request" | "purge" | null>(null);
  const progress = $derived(query.data);
  const request = $derived(progress?.request ?? null);
  const groups = $derived(destroyGroups(progress?.hosts ?? []));
  const unfinished = $derived(progress ? progress.counts.pending + progress.counts.running + progress.counts.failed : 0);
  const locked = $derived(!$authStore.can("settings.manage") || !query.isSuccess || mutation.isPending);
  const failure = $derived(mutation.error?.message ?? null);
  const purged = $derived(mutation.isSuccess && mutation.variables.action === "purge" ? purgeSummary(mutation.data as PurgeResult, label) : "");
  function open(question: "request" | "purge") { mutation.reset(); ask = question; }
</script>

{#snippet hostRow(host: DestroyHost)}
  <li class="space-y-1 py-2">
    <div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
      <span class="min-w-0 font-mono text-body-sm"><HostName name={host.fqdn} /></span>
      <LiveSteps compact announce={false} steps={destroyHostSteps(host)} label="Removal on {host.fqdn}" />
    </div>
    {#if host.residue.length}
      <div class="text-body-sm text-muted-foreground">
        Left behind:
        <ul class="list-disc pl-5 [overflow-wrap:anywhere]">{#each host.residue as item, i (i)}<li>{item}</li>{/each}</ul>
      </div>
    {/if}
  </li>
{/snippet}

<SettingsGroup id="{which}-danger" title="Removal" hideTitle>
  <SettingsRow label="Remove {label} from every host" description={request ? undefined : "Deletes the CLI, its home folder and its sign-ins on the hosts."} open={request !== null}
    {...rowReport(mutation, query, mutation.variables?.action !== "cancel")} saved={false}>
    {#snippet note()}
      {#if request}<p class="text-body-sm text-muted-foreground">Requested <Timestamp value={request.requested_at} />{request.requested_by ? ` by ${request.requested_by}` : ""}. Each host removes it at its next sync.</p>{/if}
    {/snippet}
    {#snippet control()}
      {#if request}<Button variant="outline" size="sm" disabled={locked} onclick={() => mutation.mutate({ engine: which, action: "cancel" })}>Cancel request</Button>
      {:else}<Button variant="outline" size="sm" class="text-destructive hover:text-destructive" disabled={locked} aria-label="Remove {label} from every host" onclick={() => open("request")}>Remove…</Button>{/if}
    {/snippet}
    {#if request && progress}
      <p class="text-body font-medium" aria-live="polite">{destroySummary(progress.counts)}</p>
      {#if groups.open.length}<ul class="divide-y border-y" aria-label="Hosts not finished">{#each groups.open as host (host.host_id)}{@render hostRow(host)}{/each}</ul>{/if}
      {#if groups.done.length}
        <MoreOptions label="{groups.done.length} {groups.done.length === 1 ? 'host' : 'hosts'} finished">
          <ul class="divide-y border-y" aria-label="Hosts that removed {label}">{#each groups.done as host (host.host_id)}{@render hostRow(host)}{/each}</ul>
        </MoreOptions>
      {/if}
      <Button variant="outline" size="sm" class="text-destructive hover:text-destructive" disabled={locked} onclick={() => open("purge")}>{unfinished ? "Force purge server data" : "Purge server data"}</Button>
      <p class="text-body-sm text-muted-foreground empty:hidden" role="status">{purged}</p>
    {/if}
  </SettingsRow>
</SettingsGroup>

<ConfirmDialog
  open={ask === "request"} title="Remove {label} from every host?" destructive confirmLabel="Remove {label}"
  description="Each host deletes the {label} CLI, its home folder with settings and history, and its sign-ins at its next sync. This cannot be undone."
  requireText={which} requireTextLabel="Type the engine's name to confirm" busy={mutation.isPending} error={failure}
  onConfirm={() => mutation.mutate({ engine: which, action: "request" })} onClose={() => (ask = null)}
/>
<ConfirmDialog
  open={ask === "purge"} title="{unfinished ? 'Force purge' : 'Purge'} {label} server data?" destructive confirmLabel={unfinished ? "Force purge" : "Purge"}
  description="{unfinished ? `${unfinished} ${unfinished === 1 ? 'host has' : 'hosts have'} not finished removing ${label}. ` : ''}The stored {label} accounts and sign-ins are deleted on the server. This cannot be undone."
  requireText={which} requireTextLabel="Type the engine's name to confirm" busy={mutation.isPending} error={failure}
  onConfirm={() => mutation.mutate({ engine: which, action: "purge", force: unfinished > 0 })} onClose={() => (ask = null)}
/>
