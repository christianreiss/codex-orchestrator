<script lang="ts">
  /**
   * Start an agent on a host: where, which engine, and what to do. A title is optional; without one the first
   * line of the instruction names the session. A retry after a lost response reuses the request id, so the host
   * never starts the same work twice.
   */
  import { untrack } from "svelte";
  import { createMutation, createQuery } from "@tanstack/svelte-query";
  import { resolve } from "$app/paths";
  import { api } from "#lib/api/client.ts";
  import type { DaemonHost } from "#lib/api/hostDaemons.ts";
  import { hostsListQueryOptions } from "#lib/api/hosts.ts";
  import type { Engine } from "#lib/portal/types.ts";
  import { hostBlockReason, startHosts } from "#lib/agents/daemon.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { engineLabel } from "#lib/constants/engines.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { Checkbox } from "#lib/components/ui/checkbox/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import DraftGuard from "#lib/components/page/DraftGuard.svelte";
  import { MoreOptions } from "#lib/components/page/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { focusInvalid } from "#lib/utils/first-focus.ts";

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
    /** What the sheet starts with, for a job the page already knows; the person can change it. */
    instruction?: string;
  };
  let { open = $bindable(false), hostId: preselected, hosts, stale, onrefresh, refreshing = false, onstarted, instruction = "" }: Props = $props();

  const canManage = $derived($authStore.can("agent_messaging.manage"));
  const fleet = useFleetEngines();
  let hostId = $state(0);
  let engine = $state<Engine>("codex");
  let title = $state("");
  let cwd = $state("");
  let prompt = $state("");
  $effect(() => { if (open && instruction) untrack(() => { if (!prompt.trim()) prompt = instruction; }); });
  let planFirst = $state(false);
  /** Start was pressed without an instruction. */
  let asked = $state(false);
  let form = $state<HTMLFormElement | null>(null);

  const fleetHosts = createQuery(() => ({ ...hostsListQueryOptions(), enabled: open && $authStore.can("hosts.read") }));
  const offer = $derived(startHosts(hosts, fleetHosts.data?.hosts ?? [], hostId));
  $effect(() => {
    if (!open) { asked = false; return; }
    if (preselected) hostId = preselected;
    else if (!hostId && offer.listed.length) hostId = (offer.listed.find((row) => !hostBlockReason(row)) ?? offer.listed[0]).host_id;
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

  const derivedTitle = $derived((prompt.trim().split("\n")[0] ?? "").trim().slice(0, 160));
  const directory = $derived(cwd.trim() || host?.default_cwd || "");
  // What is set in there, while More options is closed.
  const optionsSummary = $derived([title.trim(), directory, planFirst && !planReason ? "plan first" : ""].filter(Boolean).join(" · "));

  // A retry after a lost response retains the exact request key. Edits
  // during a request never change that request's target or body.
  const keys = new Map<string, string>();
  type StartBody = { host_id: number; engine: Engine; title: string; cwd: string; prompt: string; permission_mode?: "plan" };
  const start = createMutation(() => ({
    mutationFn: ({ body, key }: { body: StartBody; key: string }) => api.post<{ session_id: string }>("/admin/daemon-sessions", { ...body, client_message_id: key }),
  }));
  async function submit() {
    if (startReason || start.isPending) return;
    if (!prompt.trim()) { asked = true; return focusInvalid(form); }
    const body: StartBody = { host_id: hostId, engine, title: title.trim() || derivedTitle, cwd: cwd.trim() || host?.default_cwd || "", prompt: prompt.trim(), ...(planFirst && !planReason ? { permission_mode: "plan" as const } : {}) };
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
  function focusInstruction(event: Event) {
    // On touch the keyboard would cover the host before it was read.
    if (matchMedia("(pointer: coarse)").matches) return;
    event.preventDefault();
    document.getElementById("start-prompt")?.focus();
  }
</script>

<DraftGuard preserveOnSamePath dirty={!!prompt.trim() && prompt.trim() !== instruction} />
<Sheet.Root bind:open>
  <Sheet.Content class="flex w-full flex-col sm:max-w-lg" onOpenAutoFocus={focusInstruction}>
    <Sheet.Header><Sheet.Title>Start agent</Sheet.Title><Sheet.Description class="sr-only">Choose a host and give the agent its first instruction.</Sheet.Description></Sheet.Header>
    <form bind:this={form} id="start-agent" class="space-y-5 pb-5" novalidate onsubmit={(event) => { event.preventDefault(); void submit(); }}>
      <div class="space-y-2">
        <div class="grid gap-4 sm:grid-cols-[minmax(0,1fr)_10rem]">
          <FormField id="start-host" label="Host"><SimpleSelect id="start-host" class="w-full" value={String(hostId)} onValueChange={(value) => (hostId = Number(value))} options={[{ value: "0", label: "Choose a host" }, ...offer.listed.map((row) => ({ value: String(row.host_id), label: `${row.fqdn ?? "Unknown host"}${row.enabled && row.health.reasons.includes("heartbeat_expired") ? " · offline" : ""}` }))]} /></FormField>
          <FormField id="start-engine" label="Engine"><SimpleSelect id="start-engine" class="w-full" value={engine} onValueChange={(value) => (engine = value as Engine)} options={$fleet.enabled.map((value) => ({ value, label: engineLabel(value), disabled: !host?.engines?.includes(value as Engine) }))} /></FormField>
        </div>
        {#if startReason}
          <div class="flex flex-wrap items-center gap-x-3 gap-y-2">
            <p role="status" class="min-w-0 flex-1 text-body-sm text-warning">{startReason}</p>
            {#if stale && canManage}<Button type="button" variant="outline" size="sm" aria-disabled={refreshing} onclick={() => { if (!refreshing) onrefresh(); }}>{refreshing ? "Refreshing…" : "Refresh hosts"}</Button>{/if}
          </div>
        {/if}
        {#if offer.off.length && !stale}
          <p class="break-words text-body-sm text-muted-foreground">{#if offer.off.length === 1}<a class="link" href={resolve(`hosts/${offer.off[0].id}#host-remote`)}>{offer.off[0].fqdn}</a> is{:else}{offer.off.length} hosts are{/if} not listed: Remote starts are off there.</p>
        {/if}
      </div>
      <FormField id="start-prompt" label="Instruction" error={asked && !prompt.trim() ? "Say what the agent should do." : undefined}>
        {#snippet children({ describedBy, invalid })}<Textarea id="start-prompt" bind:value={prompt} maxlength={100000} required rows={8} placeholder="What should the agent do?" aria-describedby={describedBy} aria-invalid={invalid} onkeydown={(event: KeyboardEvent) => { if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.isComposing) { event.preventDefault(); void submit(); } }} />{/snippet}
      </FormField>
      <MoreOptions summary={optionsSummary}>
        <FormField id="start-title" label="Title"><Input id="start-title" bind:value={title} maxlength={160} placeholder={derivedTitle || "Taken from the instruction"} /></FormField>
        <FormField id="start-cwd" label="Working directory"><Input id="start-cwd" class="font-mono" bind:value={cwd} maxlength={1024} placeholder={host?.default_cwd || "Service account home directory"} /></FormField>
        <div>
          <label class="flex items-center gap-2.5 text-body font-medium {planReason ? 'text-muted-foreground' : ''}"><Checkbox bind:checked={planFirst} disabled={!!planReason} aria-describedby="start-plan-help" />Plan first, then wait for my approval</label>
          <p id="start-plan-help" class="mt-0.5 pl-[1.875rem] text-body-sm text-muted-foreground">{planReason || "It proposes a plan and changes nothing until you approve it."}</p>
        </div>
      </MoreOptions>
      {#if start.error}<p role="alert" class="rounded-lg bg-destructive-muted px-3 py-2 text-body-sm text-destructive-muted-foreground">{start.error.message} Your instruction is kept. Retry sends the same request.</p>{/if}
    </form>
    <Sheet.Footer>
      <Button variant="outline" onclick={() => (open = false)}>Cancel</Button>
      <Button type="submit" form="start-agent" disabled={!!startReason || start.isPending}>{start.isPending ? "Starting…" : "Start agent"}</Button>
    </Sheet.Footer>
  </Sheet.Content>
</Sheet.Root>
