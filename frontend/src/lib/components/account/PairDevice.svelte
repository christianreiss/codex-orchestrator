<script lang="ts">
  /**
   * Pairs one device: a one-time code to scan or to copy, and what the server has seen of it. The code
   * signs a device in, so it is dropped the moment it expires, is used, or the dialog closes.
   */
  import type { CreateQueryResult } from "@tanstack/svelte-query";
  import { untrack } from "svelte";
  import { toast } from "svelte-sonner";
  import QRCode from "qrcode";
  import Copy from "@lucide/svelte/icons/copy";
  import { api } from "#lib/api/client.ts";
  import { LiveSteps, type LiveStep } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import { wsStatus } from "#lib/stores/ws-status.ts";
  import type { CompanionDevices } from "./DeviceList.svelte";
  import { PRODUCT_NAME } from "#lib/product.ts";

  let { open = $bindable(), devices }: { open: boolean; devices: CreateQueryResult<CompanionDevices> } = $props();

  type Code = { text: string; image: string; at: string; expires: number; /** The device this code will create; an older server does not say. */ device: string | null };
  let code = $state.raw<Code | null>(null);
  let creating = $state(false);
  let failure = $state<string | null>(null);
  let copyFailed = $state(false);
  let now = $state(Date.now());
  // Answers of an earlier code, or of a dialog that was closed, are ignored.
  let round = 0;

  const left = $derived(code ? Math.max(0, Math.ceil((code.expires - now) / 1000)) : 0);
  const paired = $derived(code?.device ? devices.data?.devices.find((device) => device.id === code!.device && !device.revoked_at) : undefined);
  const live = $derived($wsStatus === "open");

  async function create(): Promise<void> {
    const mine = ++round;
    code = null;
    failure = null;
    copyFailed = false;
    creating = true;
    try {
      const answer = await api.post<{ qr: string; expires_at: string; device_id?: string }>("/admin/companion/pairings");
      const image = await QRCode.toDataURL(answer.qr, { width: 320, margin: 2, errorCorrectionLevel: "M" });
      if (mine !== round) return;
      now = Date.now();
      code = { text: answer.qr, image, at: new Date().toISOString(), expires: Date.parse(answer.expires_at), device: answer.device_id ?? null };
      void devices.refetch();
    } catch (err) {
      if (mine === round) failure = err instanceof Error ? err.message : "The server returned no reason.";
    } finally {
      if (mine === round) creating = false;
    }
  }
  $effect(() => {
    if (!open) return;
    untrack(() => void create());
    const timer = setInterval(() => { now = Date.now(); }, 1000);
    return () => { clearInterval(timer); round++; code = null; };
  });
  $effect(() => { if (code?.text && (paired || !left)) code = { ...code, text: "", image: "" }; });

  async function copy(): Promise<void> {
    copyFailed = false;
    try {
      await navigator.clipboard.writeText(code!.text);
      toast.success("Pairing code copied");
    } catch {
      copyFailed = true;
    }
  }

  const steps = $derived<LiveStep[]>([
    { id: "code", label: "Pairing code ready", state: code ? "done" : failure ? "failed" : "active", at: code?.at, detail: code ? null : failure ? "Could not create a code." : "Creating your one-time pairing code…" },
    { id: "paired", label: "Device paired", state: paired ? "done" : code && left ? "active" : "pending", at: paired?.created_at, detail: paired || !code ? null : left ? "Waiting for your device." : "The code expired before a device used it." },
  ]);
</script>

<Dialog.Root bind:open>
  <Dialog.Content size="sm">
    <Dialog.Header>
      <Dialog.Title>Pair a companion device</Dialog.Title>
      <Dialog.Description>{paired ? "Pairing is complete." : `Scan it with the ${PRODUCT_NAME} app, or copy it into the KDE Plasma widget.`}</Dialog.Description>
    </Dialog.Header>
    {#if code && !paired}
      <div class="space-y-3">
        {#if code.image}<img src={code.image} alt="One-time pairing QR code for Android" class="mx-auto w-full max-w-64 rounded-lg" />{/if}
        <div class="flex flex-wrap items-center justify-between gap-2">
          <p class="text-body tabular-nums">{left ? `Valid for ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}` : "Code expired"}</p>
          <Button variant="outline" size="sm" disabled={!code.text} onclick={copy}><Copy class="h-4 w-4" aria-hidden="true" />Copy pairing code</Button>
        </div>
        {#if copyFailed}<p role="alert" class="text-body-sm text-destructive">Copy failed. Scan the code instead.</p>{/if}
      </div>
    {/if}
    <LiveSteps {steps} label="Device pairing progress" />
    {#if failure}<p role="alert" class="text-body-sm text-destructive">{failure}</p>{/if}
    {#if paired}<p role="status" class="text-body">{paired.name} is paired and can access your account.</p>
    {:else if code && !code.device}<p class="text-body-sm text-muted-foreground">This server does not confirm pairings. Look at your devices afterwards.</p>
    {:else if code && devices.isError}<p role="alert" class="text-body-sm text-destructive">Could not check the pairing: {devices.error.message}</p>
    {:else if code && left && !live}<p class="text-body-sm text-muted-foreground">Live updates are unavailable. Check the status after scanning.</p>{/if}
    <Dialog.Footer>
      {#if paired}<Button onclick={() => (open = false)}>Done</Button>
      {:else}
        {#if code?.device && (!live || devices.isError)}<Button variant="outline" disabled={devices.isFetching} onclick={() => void devices.refetch()}>Check status</Button>{/if}
        <Button variant={code && left ? "outline" : "default"} disabled={creating} onclick={() => void create()}>{creating ? "Creating code…" : "Generate a new code"}</Button>
      {/if}
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
