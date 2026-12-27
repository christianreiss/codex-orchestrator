<script lang="ts">
  import { tick } from "svelte";
  import { createQuery } from "@tanstack/svelte-query";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import LoaderIcon from "@lucide/svelte/icons/loader-circle";
  import { DangerIcon, SuccessIcon as CheckIcon, WarningIcon } from "#lib/verdict/tone-icons.ts";
  import {
    createAgentStop,
    fetchNativeReceipt,
    nativeReceiptOutcome,
    stopFailure,
    stopMechanism,
    type RemoteTarget,
    type StopOutcome,
    type StopTarget,
  } from "#lib/api/agent-stop.ts";
  import { actionReason } from "#lib/topology/model.ts";

  /**
   * The one stop dialog. The caller names the agent (and `remote` for a host-daemon session with no registered
   * agent); how it can be stopped follows from that. Nothing runs until the primary button is pressed.
   */
  type Props = { agent: StopTarget | null; remote?: RemoteTarget | null; open: boolean };
  let { agent, remote = null, open = $bindable() }: Props = $props();

  type Phase = "confirm" | "pending" | "result" | "error";
  let phase = $state<Phase>("confirm");
  let outcome = $state<StopOutcome | null>(null);
  let failure = $state<{ message: string; uncertain: boolean } | null>(null);
  const focusById = (id: string) => document.getElementById(id)?.focus();
  // Frozen when the dialog opens: the live tree changes under a stop.
  let frozen = $state<{ agent: StopTarget | null; remote: RemoteTarget | null } | null>(null);
  let watchReceipt = $state<string | null>(null);

  const stopper = createAgentStop();
  const target = $derived(frozen ?? { agent, remote });
  const mechanism = $derived(stopMechanism(target.agent, target.remote));
  const name = $derived(target.agent?.name ?? target.remote?.title ?? "this session");
  const host = $derived(target.agent?.host ?? target.remote?.host ?? "unknown host");
  // The force route is keyed by the agent session; a daemon session with none has no record to end.
  const canForce = $derived(Boolean(target.agent) && !target.remote);
  /** A polite close needs an open relay (topology `request_close`); without one the dialog says why instead of promising a queue. */
  const closeBlocked = $derived(mechanism === "close" && target.agent?.request_close?.allowed === false ? target.agent.request_close : null);
  /** An offline agent can only be recorded as ended; a busy or paused one may come back. */
  const offlineAgent = $derived(target.agent?.state === "offline");
  const blockedLines = $derived.by(() => {
    if (!closeBlocked) return [];
    const reason = closeBlocked.reason === "agent_not_listening" ? `${name} is not listening, so a close request cannot reach it now.` : actionReason(closeBlocked.reason);
    const next = closeBlocked.reason !== "agent_not_listening" ? ""
      : offlineAgent ? "It is offline: Force end records the session as ended, without contacting it."
        : target.agent?.state === "busy" ? "It is busy; ask again when it is ready."
          : "Its relay is closed; open it with #afk in the local terminal, or force the record to end.";
    return [reason, next].filter(Boolean);
  });

  $effect(() => {
    if (open && !frozen) {
      frozen = $state.snapshot({ agent, remote });
      phase = "confirm";
      outcome = null;
      failure = null;
      watchReceipt = null;
    } else if (!open && frozen) {
      frozen = null;
      watchReceipt = null;
    }
  });

  // After a native stop the wrapper's receipt is the truth. It is read once and again on request, never on a timer.
  const receipt = createQuery(() => ({
    queryKey: ["native-stop", watchReceipt],
    enabled: open && watchReceipt !== null,
    queryFn: ({ signal }: { signal: AbortSignal }) => fetchNativeReceipt(watchReceipt!, signal),
    retry: false,
  }));
  $effect(() => {
    if (watchReceipt === null || !receipt.data) return;
    const settled = nativeReceiptOutcome(receipt.data.status);
    if (settled) outcome = settled;
  });

  const copy = $derived(
    mechanism === "daemon"
      ? { title: "Stop this session?", confirm: "Stop session", pending: "Stopping…", effects: ["The host daemon stops the process it launched, on its next sweep.", "The session record stays; the conversation can be read afterwards."] }
      : mechanism === "native"
        ? { title: "Stop this agent?", confirm: "Stop agent", pending: "Stopping…", effects: ["The wrapper that owns the process sends TERM, then KILL after five seconds if needed.", "You get its exit receipt here; if it sends none, nothing is assumed."] }
        : closeBlocked
          ? { title: "Can't ask this agent to close", confirm: "Ask to close", pending: "Asking…", effects: blockedLines }
          : { title: "Ask this agent to close?", confirm: "Ask to close", pending: "Asking…", effects: ["The request reaches the agent while it is listening.", "Nothing is stopped by force."] },
  );

  async function run(kind: "stop" | "force") {
    if (phase === "pending") return;
    phase = "pending";
    failure = null;
    try {
      const done = kind === "force" && target.agent ? await stopper.forceEnd(target.agent) : await stopper.stop(target.agent, target.remote);
      outcome = done;
      if (kind === "stop" && mechanism === "native" && target.agent) watchReceipt = target.agent.id;
      phase = "result";
      await tick();
      focusById("stop-agent-close");
    } catch (error) {
      failure = stopFailure(error);
      phase = "error";
      await tick();
      focusById("stop-agent-cancel");
    }
  }
  function dismiss() {
    if (phase === "pending") return;
    open = false;
  }
</script>

<Dialog.Root bind:open={() => open, (value) => { if (phase === "pending" && !value) return; open = value; }}>
  <!-- Focus starts on Cancel, never on a destructive or record-only action. -->
  <Dialog.Content size="sm" aria-busy={phase === "pending"} onOpenAutoFocus={(event: Event) => { event.preventDefault(); focusById("stop-agent-cancel"); }}>
    <Dialog.Header>
      <Dialog.Title>{copy.title}</Dialog.Title>
      <Dialog.Description class="break-words"><span class="font-medium text-foreground">{name}</span> on <span class="font-medium text-foreground">{host}</span></Dialog.Description>
    </Dialog.Header>

    {#if phase === "confirm" || phase === "pending" || phase === "error"}
      <ul class="space-y-1.5 text-body text-muted-foreground">
        {#each copy.effects as effect (effect)}<li>{effect}</li>{/each}
      </ul>
    {/if}

    <div aria-live="polite" class="min-h-0">
      {#if phase === "pending"}
        <p class="flex items-center gap-2 text-body text-muted-foreground"><LoaderIcon class="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> {copy.pending}</p>
      {:else if phase === "result" && outcome}
        <div class="flex gap-3 rounded-lg p-3 text-body {outcome.tone === 'warning' ? 'bg-warning-muted text-warning-muted-foreground' : 'bg-muted'}">
          {#if outcome.tone === "warning"}<WarningIcon class="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />{:else}<CheckIcon class="mt-0.5 h-4 w-4 shrink-0 text-success" aria-hidden="true" />{/if}
          <div class="min-w-0">
            <p class="font-medium">{outcome.title}</p>
            {#each outcome.lines as line (line)}<p class="mt-0.5 break-words text-body-sm {outcome.tone === 'warning' ? '' : 'text-muted-foreground'}">{line}</p>{/each}
            {#if watchReceipt !== null && !(outcome.tone === "success" && outcome.title === "Process exited")}
              <Button class="mt-2" variant="outline" size="sm" disabled={receipt.isFetching} onclick={() => void receipt.refetch()}>{receipt.isFetching ? "Checking…" : "Check receipt again"}</Button>
            {/if}
          </div>
        </div>
      {/if}
    </div>
    {#if phase === "error" && failure}
      <div role="alert" class="flex gap-3 rounded-lg bg-destructive-muted p-3 text-body text-destructive-muted-foreground">
        {#if failure.uncertain}<WarningIcon class="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />{:else}<DangerIcon class="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />{/if}
        <div class="min-w-0"><p class="font-medium">{failure.uncertain ? "Outcome not confirmed" : "Could not complete"}</p><p class="mt-0.5 break-words text-body-sm">{failure.message}</p></div>
      </div>
    {/if}

    <Dialog.Footer>
      {#if phase === "result"}
        <Button id="stop-agent-close" onclick={dismiss}>Close</Button>
      {:else}
        <Button id="stop-agent-cancel" variant="outline" onclick={dismiss} disabled={phase === "pending"}>Cancel</Button>
        {#if closeBlocked}
          {#if offlineAgent && canForce}<Button variant="destructive" onclick={() => void run("force")} disabled={phase === "pending"}>{phase === "pending" ? "Ending…" : "Force end (record only)"}</Button>{/if}
        {:else}
          <Button variant="destructive" onclick={() => void run("stop")} disabled={phase === "pending"}>{phase === "pending" ? copy.pending : phase === "error" ? "Try again" : copy.confirm}</Button>
        {/if}
      {/if}
    </Dialog.Footer>

    <!-- After the footer: the record-only action is never the first control after Cancel and Stop. -->
    {#if canForce && phase !== "result" && !(closeBlocked && offlineAgent)}
      <div class="-mx-5 -mb-5 flex flex-wrap items-center gap-x-4 gap-y-1 border-t px-5 py-3 sm:-mx-6 sm:-mb-6 sm:px-6">
        <p class="min-w-0 flex-1 basis-48 text-body-sm text-muted-foreground">Gone, but still listed? Mark the session as ended here; its process is not touched.</p>
        <Button variant="ghost" size="sm" class="-mr-2" disabled={phase === "pending"} onclick={() => void run("force")}>Force end (record only)</Button>
      </div>
    {/if}
  </Dialog.Content>
</Dialog.Root>
