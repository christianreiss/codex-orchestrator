<script lang="ts">
  /**
   * Sessions that stopped at a provider's usage limit and wait for a resume from here. The server lists
   * only stops a resume can continue; stops a resume is already carrying on are one muted line. Nothing
   * to act on: nothing on the page. On a phone several stops are one line that opens, so the accounts
   * stay on the first screen; a link to `#quota-stops` opens it as well.
   */
  import { MediaQuery } from "svelte/reactivity";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import { flip } from "svelte/animate";
  import { slide } from "svelte/transition";
  import Check from "@lucide/svelte/icons/check";
  import ChevronDown from "@lucide/svelte/icons/chevron-down";
  import { quotaStopsApi, quotaStopsKeys, quotaStopsQuery, type QuotaStop } from "#lib/api/quota-stops.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import { IconAction, Panel, StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import { WarningIcon } from "#lib/verdict/tone-icons.ts";
  import { engineLabel } from "#lib/constants/engines.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { motionMs } from "#lib/utils/motion.ts";
  import { isOpenStop, quotaStopFolder, quotaStopLastError, quotaStopLimit, quotaStopResumePlan, quotaStopWindowText } from "./quota-stops";

  const canRead = $derived($authStore.can("agent_messaging.read"));
  const canManage = $derived($authStore.can("agent_messaging.manage"));
  const query = quotaStopsQuery(() => canRead);
  const qc = useQueryClient();

  let resuming = $state<QuotaStop | null>(null);
  let dismissing = $state<QuotaStop | null>(null);
  let error = $state<string | null>(null);
  // One request id per opened dialog: a retried click is the same resume, never a second one.
  let requestId = $state("");

  const resume = createMutation(() => ({
    mutationFn: (stop: QuotaStop) => quotaStopsApi.resume(stop.id, { expected_version: stop.version, client_request_id: requestId }),
    onMutate: () => { error = null; },
    onSuccess: (result) => {
      resuming = null;
      toast.success(result.switch_requested ? "Resume armed; the account switch was requested too" : "Resume armed");
    },
    onError: (failure) => { error = failure.message; },
    onSettled: () => { void qc.invalidateQueries({ queryKey: quotaStopsKeys.all() }); },
  }));
  const dismiss = createMutation(() => ({
    mutationFn: (stop: QuotaStop) => quotaStopsApi.dismiss(stop.id, { expected_version: stop.version }),
    onMutate: () => { error = null; },
    onSuccess: () => { dismissing = null; toast.success("Marked handled"); },
    onError: (failure) => { error = failure.message; },
    onSettled: () => { void qc.invalidateQueries({ queryKey: quotaStopsKeys.all() }); },
  }));

  const stops = $derived((query.data?.stops ?? []).filter(isOpenStop));
  const recovering = $derived((query.data?.stops ?? []).filter((stop) => stop.state === "recovering").length);
  const FEW = 3;
  let all = $state(false);
  const shown = $derived(all || stops.length <= FEW + 1 ? stops : stops.slice(0, FEW));
  const phone = new MediaQuery("max-width: 639px");
  let unfolded = $state(false);
  const folds = $derived(phone.current && stops.length > 1);
  const folded = $derived(folds && !unfolded);
  $effect(() => { if (page.url.hash === "#quota-stops") unfolded = true; });
  const plan = $derived(resuming ? quotaStopResumePlan(resuming) : null);
  const agentName = (stop: QuotaStop) => stop.agent.launch_name ?? stop.native_session_id.slice(0, 8);
  const openResume = (stop: QuotaStop) => { error = null; requestId = crypto.randomUUID(); resuming = stop; };
</script>

{#snippet more(which: string)}<p class="text-body-sm text-muted-foreground" data-testid="quota-stops-recovering">{recovering} {which}stopped {recovering === 1 ? "session is resuming on its" : "sessions are resuming on their"} own.</p>{/snippet}

{#if canRead && query.isError}
  <StateBlock state={stops.length ? "stale" : "error"} cause={query.error} message={`Could not load stopped sessions: ${query.error.message}`} onRetry={() => void query.refetch()} />
{/if}
{#if canRead && stops.length}
  <section id="quota-stops" class="scroll-mt-20" aria-labelledby="quota-stops-title">
    <h2 id="quota-stops-title" class="sr-only">Sessions stopped at a usage limit</h2>
    {#if folds}
      <button type="button" class={cn("flex min-h-11 w-full items-center gap-3 rounded-xl border bg-card px-4 py-2 text-left text-body font-medium outline-hidden focus-visible:ring-2 focus-visible:ring-ring", !folded && "mb-2")} aria-expanded={!folded} data-testid="quota-stops-toggle" onclick={() => (unfolded = !unfolded)}>
        <span class="min-w-0 flex-1"><WarningIcon class="mr-3 inline h-5 w-5 align-[-0.25em] text-warning" aria-hidden="true" />{stops.length} sessions stopped at a limit</span>
        <ChevronDown class={cn("h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-200 ease-operator", !folded && "rotate-180")} aria-hidden="true" />
      </button>
    {/if}
    {#if !folded}<Panel as="ul" label="Sessions stopped at a usage limit">
      {#each shown as stop (stop.id)}
        <li class="flex items-start gap-3 px-4 py-3" data-testid="quota-stop" animate:flip={{ duration: motionMs(220) }} out:slide={{ duration: motionMs(180) }}>
          <WarningIcon class="mt-px h-5 w-5 shrink-0 text-warning" aria-hidden="true" />
          <div class="flex min-w-0 flex-1 flex-col gap-x-6 gap-y-2.5 sm:flex-row sm:items-center">
            <div class="min-w-0 flex-1">
              <p class="text-body [overflow-wrap:anywhere]"><span class="font-medium">{agentName(stop)}</span> stopped at {quotaStopLimit(stop)}</p>
              <!-- The engine is named: the list covers every engine, whatever the open tab. -->
              <p class="text-body-sm text-muted-foreground">{engineLabel(stop.engine)}{" · "}<a class="hover:text-foreground hover:underline" href={resolve(`hosts/${stop.host.id}`)}>{stop.host.fqdn ?? `Host ${stop.host.id}`}</a>{#if quotaStopFolder(stop)}{", in "}<span title={stop.cwd}>{quotaStopFolder(stop)}</span>{/if}{" · "}<Timestamp value={stop.stopped_at} compact />{#if stop.reset_at}{" · resets "}<Timestamp value={stop.reset_at} compact />{/if}</p>
              {#if stop.last_error}<p class="text-body-sm text-warning">{quotaStopLastError(stop)}</p>{/if}
            </div>
            {#if canManage}
              <div class="flex shrink-0 items-center gap-1">
                <Button size="sm" variant="outline" aria-label={`Resume ${agentName(stop)}`} onclick={() => openResume(stop)}>Resume…</Button>
                <IconAction size="sm" label={`Mark ${agentName(stop)} handled`} onclick={() => { error = null; dismissing = stop; }}>{#snippet tip()}Mark handled{/snippet}<Check aria-hidden="true" /></IconAction>
              </div>
            {/if}
          </div>
        </li>
      {/each}
      {#if shown.length < stops.length}<li class="px-2 py-1"><Button variant="ghost" size="sm" onclick={() => (all = true)}>Show all {stops.length}</Button></li>{/if}
      {#if recovering > 0}<li class="px-4 py-2.5">{@render more("more ")}</li>{/if}
    </Panel>{/if}
  </section>
{:else if canRead && !query.isError && recovering > 0}
  {@render more("")}
{/if}

<ConfirmDialog
  open={resuming !== null}
  size="md"
  title={resuming ? `Resume ${agentName(resuming)}?` : "Resume session?"}
  description={plan?.text}
  confirmLabel="Resume session"
  confirmDisabled={!plan?.remote}
  busy={resume.isPending}
  {error}
  onConfirm={() => { if (resuming && plan?.remote) resume.mutate(resuming); }}
  onClose={() => (resuming = null)}
>
  {#if resuming?.resume}
    <div class="grid gap-1.5">
      <span class="text-body-sm font-medium">{plan?.remote ? "Or resume it by hand on the host" : "Command"}</span>
      <div class="flex items-center gap-2">
        <code class="min-w-0 flex-1 truncate rounded-md bg-muted px-2 py-1 font-mono text-body-sm">{resuming.resume.command}</code>
        <CopyButton value={resuming.resume.command} label="Copy" size="sm" toastMessage="Command copied" />
      </div>
      <p class="text-caption text-muted-foreground [overflow-wrap:anywhere]">
        On {resuming.host.fqdn ?? `host ${resuming.host.id}`}{#if resuming.username}{" as "}{resuming.username}{/if}{#if resuming.cwd}{" in "}{resuming.cwd}{/if}. It stopped at the {quotaStopWindowText(resuming)}.
      </p>
    </div>
  {/if}
</ConfirmDialog>

<ConfirmDialog
  open={dismissing !== null}
  title={dismissing ? `Mark ${agentName(dismissing)} handled?` : "Mark handled?"}
  description="The stop leaves the list of what needs you. A resume you started for it from here is ended; a message already handed to the session is not taken back."
  confirmLabel="Mark handled"
  busy={dismiss.isPending}
  {error}
  onConfirm={() => { if (dismissing) dismiss.mutate(dismissing); }}
  onClose={() => (dismissing = null)}
/>
