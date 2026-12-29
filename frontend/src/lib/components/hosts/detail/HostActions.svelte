<script lang="ts">
  /** What can be done with this host: behind More the rare things, deleting last, and starting an agent on it. */
  import { resolve } from "$app/paths";
  import Copy from "@lucide/svelte/icons/copy";
  import Download from "@lucide/svelte/icons/download";
  import Ellipsis from "@lucide/svelte/icons/ellipsis";
  import KeyRound from "@lucide/svelte/icons/key-round";
  import Play from "@lucide/svelte/icons/play";
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import Usb from "@lucide/svelte/icons/usb";
  import { toast } from "svelte-sonner";
  import { hostDaemonQuery } from "#lib/api/hostDaemons.ts";
  import { hostInstalled } from "#lib/api/hosts.ts";
  import type { HostDetail } from "#lib/api/types.ts";
  import { readOnlyReason } from "#lib/auth/capabilities.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { copyTextToClipboard } from "#lib/utils/clipboard.ts";

  type Props = { host: HostDetail; id: string; onInstall: () => void; onRescueIdentity: () => void; onRenew: () => void; onDelete: () => void };
  let { host, id, onInstall, onRescueIdentity, onRenew, onDelete }: Props = $props();

  // The host page keys this component by host id, so one instance belongs to one host.
  // svelte-ignore state_referenced_locally
  const daemon = hostDaemonQuery(id);
  const canStart = $derived($authStore.can("agent_messaging.manage") && !!daemon.data?.enabled);
  const canManage = $derived($authStore.can("hosts.manage"));
  const canTransition = $derived($authStore.can("hosts.security_transition"));
  async function copyName(): Promise<void> {
    if (await copyTextToClipboard(host.fqdn)) toast.success("Name copied");
    else toast.error("Could not copy the name");
  }
</script>

<DropdownMenu.Root>
  <DropdownMenu.Trigger>
    {#snippet child({ props })}<Button {...props} variant="ghost" size="icon" class="text-muted-foreground hover:text-foreground pointer-coarse:h-11 pointer-coarse:w-11" aria-label="More host actions" title="More"><Ellipsis class="h-4 w-4" aria-hidden="true" /></Button>{/snippet}
  </DropdownMenu.Trigger>
  <DropdownMenu.Content align="end" class="w-52">
    <DropdownMenu.Item onSelect={() => void copyName()}><Copy /> Copy name</DropdownMenu.Item>
    <!-- Not installed yet: the notice on the page holds the one install action. -->
    {#if hostInstalled(host)}<DropdownMenu.Item disabled={!canManage} title={canManage ? undefined : readOnlyReason("hosts.manage")} onSelect={onInstall}><Download /> Reinstall…</DropdownMenu.Item>{/if}
    {#if host.rescue_media}<DropdownMenu.Item disabled={!canTransition} title={canTransition ? undefined : readOnlyReason("hosts.security_transition")} onSelect={onRescueIdentity}><Usb /> Media identity…</DropdownMenu.Item>{/if}
    <DropdownMenu.Item disabled={!canTransition} title={canTransition ? undefined : readOnlyReason("hosts.security_transition")} onSelect={onRenew}><KeyRound /> Renew key…</DropdownMenu.Item>
    <DropdownMenu.Separator />
    <DropdownMenu.Item disabled={!canTransition} title={canTransition ? undefined : readOnlyReason("hosts.security_transition")} class="text-destructive [&>svg:first-child]:text-destructive" onSelect={onDelete}><Trash2 /> Delete host…</DropdownMenu.Item>
  </DropdownMenu.Content>
</DropdownMenu.Root>
{#if canStart}<Button href={resolve(`agents?host=${id}`)}><Play class="h-4 w-4" aria-hidden="true" /> Start agent</Button>{/if}
