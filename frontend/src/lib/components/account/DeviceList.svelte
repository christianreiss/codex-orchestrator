<script lang="ts" module>
  export type CompanionDevice = { id: string; name: string; created_at: string; last_seen_at: string | null; revoked_at: string | null };
  export type CompanionDevices = { devices: CompanionDevice[]; push_configured: boolean };
</script>

<script lang="ts">
  /** Phones and desktop widgets that are signed in as you: pair one, or revoke it. */
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import Smartphone from "@lucide/svelte/icons/smartphone";
  import Unplug from "@lucide/svelte/icons/unplug";
  import { expectCompanionDevices } from "#lib/api/answer-shape.ts";
  import { api } from "#lib/api/client.ts";
  import { IconAction, SettingsGroup, SettingsRow, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { authStore } from "#lib/stores/auth.ts";
  import PairDevice from "./PairDevice.svelte";

  const qc = useQueryClient();
  const queryKey = ["companion-devices"] as const;
  const devices = createQuery<CompanionDevices>(() => ({ queryKey, queryFn: async () => expectCompanionDevices<CompanionDevices>(await api.get("/admin/companion/devices")) }));
  const list = $derived(devices.data?.devices.filter((device) => !device.revoked_at) ?? []);
  /** Firebase is set up on the server: the row is for people who can do that. */
  const pushMissing = $derived(devices.data?.push_configured === false && $authStore.roles.some((role) => role === "owner" || role === "admin"));

  let pairing = $state(false);
  let revoking = $state.raw<CompanionDevice | null>(null);
  let revokeOpen = $state(false);
  const revoke = createMutation<unknown, Error, CompanionDevice>(() => ({
    mutationFn: (device) => api.delete(`/admin/companion/devices/${device.id}`),
    onSuccess: async (_data, device) => {
      await qc.invalidateQueries({ queryKey });
      toast.success(`${device.name} revoked`);
    },
    onSettled: () => { revokeOpen = false; },
  }));
  const failed = (device: CompanionDevice) => (revoke.error && revoke.variables.id === device.id ? `Could not revoke ${device.name}: ${revoke.error.message}. It may still have access.` : null);
</script>

{#snippet connected(device: CompanionDevice)}{#if device.last_seen_at}Connected <Timestamp value={device.last_seen_at} />{:else}Never connected{/if}{/snippet}

<SettingsGroup
  id="devices" title="Companion devices" description="An Android phone or KDE Plasma widget, signed in as you."
  loading={devices.isPending && "Loading your devices"} rows={2} failed={devices.isError && !devices.data && { message: `Could not load your devices: ${devices.error.message}`, cause: devices.error, onRetry: () => void devices.refetch() }}
>
  {#snippet actions()}<Button variant="outline" size="sm" onclick={() => (pairing = true)}><Smartphone class="h-4 w-4" aria-hidden="true" />Pair companion device</Button>{/snippet}
  {#if list.length}
    <ul class="divide-y" aria-label="Paired companion devices">
      {#each list as device (device.id)}
        <li>
          <SettingsRow label={device.name} error={failed(device)}>
            {#snippet note()}<p class="text-body-sm text-muted-foreground"><span class="max-sm:hidden">Paired <Timestamp value={device.created_at} /></span><span class="sm:hidden">{@render connected(device)}</span></p>{/snippet}
            {#snippet control()}
              <span class="row-actions"><IconAction size="sm" label="Revoke {device.name}" onclick={() => { revoking = device; revokeOpen = true; }}><Unplug aria-hidden="true" /></IconAction></span>
              <span class="text-body-sm text-muted-foreground max-sm:hidden">{@render connected(device)}</span>
            {/snippet}
          </SettingsRow>
        </li>
      {/each}
    </ul>
  {:else}<p class="px-4 py-3.5 text-body text-muted-foreground">No paired devices</p>{/if}
  {#if pushMissing}<SettingsRow label="Android notifications" value="Not set up">{#snippet info()}<p>They need Firebase, which is set up on the server. Pairing works without it.</p>{/snippet}</SettingsRow>{/if}
</SettingsGroup>

<PairDevice bind:open={pairing} {devices} />
<ConfirmDialog
  bind:open={revokeOpen}
  title={`Revoke ${revoking?.name ?? "this device"}?`}
  description="It is signed out at once. To use it again, pair it with a new code."
  confirmLabel="Revoke device"
  destructive
  busy={revoke.isPending}
  onConfirm={() => { if (revoking) revoke.mutate(revoking); }}
/>
