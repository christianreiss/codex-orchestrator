<script lang="ts">
  import { tick } from "svelte";
  import { toStore } from "svelte/store";
  import { createQuery } from "@tanstack/svelte-query";
  import * as Dialog from "$lib/components/ui/dialog";
  import { Button } from "$lib/components/ui/button";
  import LoaderIcon from "@lucide/svelte/icons/loader-circle";
  import CheckIcon from "@lucide/svelte/icons/circle-check";
  import AlertIcon from "@lucide/svelte/icons/triangle-alert";
  import {
    createAgentStop,
    fetchNativeReceipt,
    nativeReceiptOutcome,
    stopFailure,
    stopMechanism,
    type RemoteTarget,
    type StopOutcome,
    type StopTarget,
  } from "$lib/api/agent-stop";

  /**
   * The one stop dialog. The caller names the agent (and, for a host-daemon
   * session with no registered agent, `remote`); the mechanism follows from
   * that. The dialog is the confirmation: nothing runs until the primary
   * button is pressed, and a remote stop has no other path.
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
  const receipt = createQuery(toStore(() => ({
    queryKey: ["native-stop", watchReceipt],
    enabled: open && watchReceipt !== null,
    queryFn: ({ signal }: { signal: AbortSignal }) => fetchNativeReceipt(watchReceipt!, signal),
    retry: false,
  })));
  $effect(() => {
    if (watchReceipt === null || !$receipt.data) return;
    const settled = nativeReceiptOutcome($receipt.data.status);
    if (settled) outcome = settled;
  });

  const copy = $derived(
    mechanism === "daemon"
      ? { title: "Stop this session?", confirm: "Stop session", pending: "Stopping…", effects: ["The host daemon stops the process it launched, on its next sweep.", "The session record stays; the conversation can be read afterwards."] }
      : mechanism === "native"
        ? { title: "Stop this agent?", confirm: "Stop agent", pending: "Stopping…", effects: ["The wrapper that owns the process sends TERM, then KILL after five seconds if needed.", "You get its exit receipt here; if it sends none, nothing is assumed."] }
        : { title: "Ask this agent to close?", confirm: "Ask to close", pending: "Asking…", effects: ["The request is queued; the agent picks it up the next time it listens.", "Nothing is stopped by force. A busy agent may finish its turn first."] },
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
      <Dialog.Description>{name} on {host}</Dialog.Description>
    </Dialog.Header>

    <dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 rounded-md border bg-muted/40 p-3 text-body-sm">
      <dt class="text-muted-foreground">Agent</dt><dd class="min-w-0 break-words font-medium">{name}</dd>
      <dt class="text-muted-foreground">Host</dt><dd class="min-w-0 break-words font-medium">{host}</dd>
    </dl>

    {#if phase === "confirm" || phase === "pending" || phase === "error"}
      <ul class="space-y-1 text-body-sm text-muted-foreground">
        {#each copy.effects as effect (effect)}<li>• {effect}</li>{/each}
      </ul>
    {/if}

    <div aria-live="polite" class="min-h-0">
      {#if phase === "pending"}
        <p class="flex items-center gap-2 text-body-sm text-muted-foreground"><LoaderIcon class="h-4 w-4 animate-spin motion-reduce:animate-none" /> {copy.pending}</p>
      {:else if phase === "result" && outcome}
        <div class="rounded-md border p-3 text-body-sm {outcome.tone === 'warning' ? 'border-warning/30 bg-warning-muted text-warning-muted-foreground' : 'border-success/30 bg-success-muted text-success-muted-foreground'}">
          <p class="flex items-center gap-2 font-medium">{#if outcome.tone === "warning"}<AlertIcon class="h-4 w-4" />{:else}<CheckIcon class="h-4 w-4" />{/if} {outcome.title}</p>
          {#each outcome.lines as line (line)}<p class="mt-1">{line}</p>{/each}
          {#if watchReceipt !== null && !(outcome.tone === "success" && outcome.title === "Process exited")}
            <Button class="mt-2" variant="outline" size="sm" disabled={$receipt.isFetching} onclick={() => void $receipt.refetch()}>{$receipt.isFetching ? "Checking…" : "Check receipt again"}</Button>
          {/if}
        </div>
      {/if}
    </div>
    {#if phase === "error" && failure}
      <div role="alert" class="rounded-md border border-destructive/30 bg-destructive-muted p-3 text-body-sm text-destructive-muted-foreground">
        <p class="flex items-center gap-2 font-medium"><AlertIcon class="h-4 w-4" /> {failure.uncertain ? "Outcome not confirmed" : "Could not complete"}</p>
        <p class="mt-1">{failure.message}</p>
      </div>
    {/if}

    {#if canForce && phase !== "result"}
      <div class="border-t pt-3">
        <Button variant="ghost" size="sm" disabled={phase === "pending"} onclick={() => void run("force")}>Force end (record only)</Button>
        <p class="mt-1 text-caption text-muted-foreground">Marks the session as ended on the server without contacting the agent or stopping its process. Use it for a session that is gone but still listed.</p>
      </div>
    {/if}

    <Dialog.Footer>
      {#if phase === "result"}
        <Button id="stop-agent-close" onclick={dismiss}>Close</Button>
      {:else}
        <Button id="stop-agent-cancel" variant="outline" onclick={dismiss} disabled={phase === "pending"}>Cancel</Button>
        <Button variant="destructive" onclick={() => void run("stop")} disabled={phase === "pending"}>{phase === "pending" ? copy.pending : phase === "error" ? "Try again" : copy.confirm}</Button>
      {/if}
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
