<script lang="ts">
  /**
   * "Start agent": start work on a host daemon (PLAN WA6). What was the start
   * dialog of the Remote sessions view; the sessions themselves are ordinary
   * rows of the Agents list now. A retry after a lost response reuses the
   * request id, so the host never starts the same work twice.
   */
  import { createMutation } from "@tanstack/svelte-query";
  import { api } from "#lib/api/client.ts";
  import type { DaemonHost } from "#lib/api/hostDaemons.ts";
  import type { Engine } from "#lib/portal/types.ts";
  import { hostBlockReason } from "#lib/agents/daemon.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { engineLabel } from "#lib/constants/engines.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { Checkbox } from "#lib/components/ui/checkbox/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";

  type Props = {
    open: boolean;
    /** Preselected host (`?host=<id>`, a host page, a graph node). */
    hostId?: number;
    hosts: DaemonHost[];
    /**
     * The host list could not be read or never loaded: starting waits for a refresh, which the
     * sheet offers itself. A dropped live link is not stale (INT-6: staleness never blocks).
     */
    stale: boolean;
    /** Re-read the host list (`host-daemons`); the sheet's **Refresh hosts** (AGENTS-09). */
    onrefresh: () => void;
    /** The host list is being re-read. */
    refreshing?: boolean;
    onstarted: (sessionId: string) => void;
  };
  let { open = $bindable(false), hostId: preselected, hosts, stale, onrefresh, refreshing = false, onstarted }: Props = $props();

  const canManage = $derived($authStore.can("agent_messaging.manage"));
  const fleet = useFleetEngines();
  let hostId = $state(0);
  let engine = $state<Engine>("codex");
  let title = $state("");
  let cwd = $state("");
  let prompt = $state("");
  let planFirst = $state(false);

  $effect(() => {
    if (!open) return;
    if (preselected) hostId = preselected;
    else if (!hostId && hosts.length) hostId = (hosts.find((row) => !hostBlockReason(row)) ?? hosts[0]).host_id;
  });
  const host = $derived(hosts.find((row) => row.host_id === hostId));
  $effect(() => {
    if (host?.engines?.length && !host.engines.includes(engine)) engine = host.engines[0];
  });
  const startReason = $derived(!canManage ? "Remote session management is required." : stale ? "Refresh host status before starting work." : hostBlockReason(host) || (host?.engines?.includes(engine) ? "" : "This engine is not ready on the host."));
  // Plan mode is a native Claude/Grok permission mode (server PLAN_ENGINES);
  // Codex and Kimi Code have none, and a daemon older than cxx 0.9.146 would
  // ignore it, so the server refuses all three cases.
  const planReason = $derived(engine === "codex" || engine === "kimi" ? `${engineLabel(engine)} has no plan mode; its sessions always run with the host's security posture.` : (host?.permission_mode_version ?? 0) < 1 ? "This host's daemon predates plan mode. Update cxx to 0.9.146 or newer." : "");

  // A retry after a lost response retains the exact request key. Edits
  // during a request never change that request's target or body.
  const keys = new Map<string, string>();
  type StartBody = { host_id: number; engine: Engine; title: string; cwd: string; prompt: string; permission_mode?: "plan" };
  const start = createMutation(() => ({
    mutationFn: ({ body, key }: { body: StartBody; key: string }) => api.post<{ session_id: string }>("/admin/daemon-sessions", { ...body, client_message_id: key }),
  }));
  async function submit() {
    if (startReason || !title.trim() || !prompt.trim() || start.isPending) return;
    const body: StartBody = { host_id: hostId, engine, title: title.trim(), cwd: cwd.trim() || host?.default_cwd || "", prompt: prompt.trim(), ...(planFirst && !planReason ? { permission_mode: "plan" as const } : {}) };
    const signature = JSON.stringify([$authStore.user?.id, body]);
    const key = keys.get(signature) ?? crypto.randomUUID();
    keys.set(signature, key);
    try {
      const result = await start.mutateAsync({ body, key });
      keys.delete(signature);
      if (prompt.trim() === body.prompt) prompt = "";
      title = "";
      open = false;
      onstarted(result.session_id);
    } catch { /* The inline error and unchanged draft remain available. */ }
  }
</script>

<Sheet.Root bind:open>
  <Sheet.Content class="flex w-full flex-col overflow-y-auto sm:max-w-lg">
    <Sheet.Header><Sheet.Title>Start agent</Sheet.Title><Sheet.Description>Choose a host and give the agent its first instruction. It appears in the Agents list.</Sheet.Description></Sheet.Header>
    <form class="mt-6 space-y-5" onsubmit={(event) => { event.preventDefault(); void submit(); }}>
      <div class="space-y-1.5"><label class="text-body-sm font-medium" for="start-host">Host</label><SimpleSelect id="start-host" class="w-full" value={String(hostId)} onValueChange={(value) => (hostId = Number(value))} options={[{ value: "0", label: "Choose a host" }, ...hosts.map((row) => ({ value: String(row.host_id), label: `${row.fqdn ?? "Unknown host"}${!row.enabled ? " · Disabled" : ""}` }))]} /></div>
      <div class="space-y-1.5"><label class="text-body-sm font-medium" for="start-engine">Engine</label><SimpleSelect id="start-engine" class="w-full" value={engine} onValueChange={(value) => (engine = value as Engine)} options={$fleet.enabled.map((value) => ({ value, label: engineLabel(value), disabled: !host?.engines?.includes(value as Engine) }))} /></div>
      <div class="space-y-1.5"><label class="text-body-sm font-medium" for="start-title">Title</label><Input id="start-title" bind:value={title} maxlength={160} required placeholder="What should this session accomplish?" /></div>
      <div class="space-y-1.5"><label class="text-body-sm font-medium" for="start-prompt">Instruction</label><Textarea id="start-prompt" bind:value={prompt} maxlength={100000} required rows={5} placeholder="Describe the task…" /></div>
      <details class="rounded-md border p-3"><summary class="cursor-pointer text-body-sm font-medium">Working directory</summary><div class="mt-3 space-y-1.5"><label class="text-body-sm" for="start-cwd">Working directory</label><Input id="start-cwd" bind:value={cwd} maxlength={1024} placeholder={host?.default_cwd || "Service account home directory"} /></div></details>
      <fieldset class="space-y-1.5 rounded-md border p-3">
        <legend class="px-1 text-body-sm font-medium">Permission mode</legend>
        <label class="flex items-start gap-2 text-body-sm"><Checkbox class="mt-0.5" bind:checked={planFirst} disabled={!!planReason} aria-describedby="start-plan-help" /><span>Plan first, then wait for my approval</span></label>
        <p id="start-plan-help" class="text-caption text-muted-foreground">{planReason || "The agent runs in native plan mode, proposes a plan and asks you to approve, reject or revise it before it changes anything."}</p>
      </fieldset>
      {#if startReason}
        <div class="flex flex-wrap items-center gap-x-3 gap-y-2">
          <p role="status" class="min-w-0 flex-1 text-body-sm text-muted-foreground">{startReason}</p>
          {#if stale && canManage}<Button type="button" variant="outline" size="sm" aria-disabled={refreshing} onclick={() => { if (!refreshing) onrefresh(); }}>{refreshing ? "Refreshing…" : "Refresh hosts"}</Button>{/if}
        </div>
      {/if}
      {#if start.error}<p role="alert" class="text-body-sm text-destructive">{start.error.message} Your instruction is kept. Retry sends the same request.</p>{/if}
      <Button type="submit" class="w-full" disabled={!!startReason || !title.trim() || !prompt.trim() || start.isPending}>{start.isPending ? "Starting…" : "Start agent"}</Button>
    </form>
  </Sheet.Content>
</Sheet.Root>
