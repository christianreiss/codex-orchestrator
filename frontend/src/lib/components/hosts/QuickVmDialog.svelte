<script lang="ts">
  import type { Engine } from "../../constants/engines";
  import { formatDateTime } from "#lib/utils/format.ts";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import Cpu from "@lucide/svelte/icons/cpu";
  import Sparkles from "@lucide/svelte/icons/sparkles";
  import Layers from "@lucide/svelte/icons/layers";
  import Zap from "@lucide/svelte/icons/zap";
  import { toast } from "svelte-sonner";
  import { createQuickRegisterMutation } from "#lib/api/hosts.ts";
  import { ReadonlyCodeBlock } from "#lib/components/ui/code-block/index.ts";
  import { autoCopyText } from "#lib/utils/clipboard.ts";
  import type { HostRegisterResponse } from "#lib/api/types.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { engineLabel } from "#lib/constants/engines.ts";

  type Props = {
    open: boolean;
    onOpenChange?: (open: boolean) => void;
  };
  let { open = $bindable(false), onOpenChange }: Props = $props();

  const mutation = createQuickRegisterMutation();
  // A fleet-disabled engine is not part of the fleet: no button, and "All
  // engines" provisions every engine that is on (the server answers 409 otherwise).
  const fleet = useFleetEngines();
  const allLabel = "All engines";
  const allHint = $derived(
    $fleet.enabled.length === 0
      ? "Every engine is off"
      : $fleet.enabled.map((engine) => engineLabel(engine)).join(" + "),
  );
  let result = $state<HostRegisterResponse | null>(null);
  let pending = $state<Engine | "all" | null>(null);

  async function spin(engines: (Engine)[], key: Engine | "all"): Promise<void> {
    pending = key;
    try {
      const data = await mutation.mutateAsync({ engines });
      result = data;
      await autoCopyText(
        data.installer.command,
        "Installer command copied",
        "Quick VM provisioned",
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to provision";
      toast.error(msg);
    } finally {
      pending = null;
    }
  }

  function handleOpenChange(value: boolean): void {
    if (!value) result = null;
    open = value;
    onOpenChange?.(value);
  }
</script>

<Dialog.Root bind:open onOpenChange={handleOpenChange}>
  <Dialog.Content>
    <Dialog.Header>
      <Dialog.Title>Quick VM</Dialog.Title>
      <Dialog.Description>
        Register a throwaway host with a single click. The install command works for
        30 minutes; the host itself is removed 2 hours after its last contact.
      </Dialog.Description>
    </Dialog.Header>

    {#if !result}
      <div class="grid grid-cols-1 gap-3 py-2 sm:grid-cols-2">
        {#if $fleet.isEnabled("codex")}
        <button
          type="button"
          class="flex flex-col items-center justify-center gap-2 rounded-md border border-input bg-background p-4 transition-colors hover:bg-accent disabled:opacity-50"
          disabled={pending !== null}
          onclick={() => spin(["codex"], "codex")}
        >
          <Cpu class="h-7 w-7 text-persona-codex" />
          <span class="text-body font-semibold">Codex only</span>
          <span class="text-body-sm text-muted-foreground">Default engine</span>
          {#if pending === "codex"}<span class="text-body-sm text-muted-foreground">Working…</span>{/if}
        </button>
        {/if}
        {#if $fleet.isEnabled("claude")}
        <button
          type="button"
          class="flex flex-col items-center justify-center gap-2 rounded-md border border-input bg-background p-4 transition-colors hover:bg-accent disabled:opacity-50"
          disabled={pending !== null}
          onclick={() => spin(["claude"], "claude")}
        >
          <Sparkles class="h-7 w-7 text-persona-claude" />
          <span class="text-body font-semibold">Claude only</span>
          <span class="text-body-sm text-muted-foreground">Claude Code</span>
          {#if pending === "claude"}<span class="text-body-sm text-muted-foreground">Working…</span>{/if}
        </button>
        {/if}
        {#if $fleet.isEnabled("grok")}
        <button type="button"
          class="flex flex-col items-center justify-center gap-2 rounded-md border border-input bg-background p-4 transition-colors hover:bg-accent disabled:opacity-50"
          disabled={pending !== null}
          onclick={() => spin(["grok"], "grok")}>
          <Zap class="h-7 w-7 text-persona-grok" />
          <span class="text-body font-semibold">Grok only</span>
          <span class="text-body-sm text-muted-foreground">Grok Build · cgx</span>
          {#if pending === "grok"}<span class="text-body-sm text-muted-foreground">Working…</span>{/if}
        </button>
        {/if}
        {#if $fleet.isEnabled("kimi")}
        <button type="button"
          class="flex flex-col items-center justify-center gap-2 rounded-md border border-input bg-background p-4 transition-colors hover:bg-accent disabled:opacity-50"
          disabled={pending !== null}
          onclick={() => spin(["kimi"], "kimi")}>
          <Zap class="h-7 w-7 text-persona-kimi" />
          <span class="text-body font-semibold">Kimi Code only</span>
          <span class="text-body-sm text-muted-foreground">Kimi Code Build · ckx</span>
          {#if pending === "kimi"}<span class="text-body-sm text-muted-foreground">Working…</span>{/if}
        </button>
        {/if}
        <button
          type="button"
          class="flex flex-col items-center justify-center gap-2 rounded-md border border-input bg-background p-4 transition-colors hover:bg-accent disabled:opacity-50"
          disabled={pending !== null || $fleet.enabled.length === 0}
          style="grid-column: 1 / -1"
          onclick={() => spin([...$fleet.enabled], "all")}
        >
          <Layers class="h-7 w-7 text-primary" />
          <span class="text-body font-semibold">{allLabel}</span>
          <span class="text-body-sm text-muted-foreground">{allHint}</span>
          {#if pending === "all"}<span class="text-body-sm text-muted-foreground">Working…</span>{/if}
        </button>
      </div>
    {:else}
      <div class="space-y-3 py-2">
        <div class="rounded-md border border-success/25 bg-success-muted px-3 py-2 text-body">
          Provisioned <span class="font-mono">{result.host.fqdn ?? "(unknown)"}</span>. The command expires {formatDateTime(result.installer.expires_at)}.
        </div>
        <ReadonlyCodeBlock
          id="quickvm-installer"
          label="Installer command"
          value={result.installer.command}
          wrap
          rows={4}
        />
        <div class="flex justify-end gap-2">
          <Button variant="secondary" onclick={() => (result = null)}>Spin another</Button>
        </div>
      </div>
    {/if}
  </Dialog.Content>
</Dialog.Root>
