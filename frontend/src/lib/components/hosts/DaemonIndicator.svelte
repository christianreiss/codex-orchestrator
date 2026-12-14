<script lang="ts">
  /**
   * A host's daemon in words (daemon-indicator.ts): Ready is plain text, a state that settles by
   * itself (busy, reconnecting, installing, access closed) is muted, and only a fault the operator
   * has to fix keeps the danger glyph and tone (operator rule C1, contract rule `engine_dot`).
   *
   * In the Hosts list (`row`) it is a secondary line under the engine names, in the muted ink so it
   * never reads like a third engine; only the fault keeps its danger tone. The host page (`detail`)
   * shows the state in its own ink and spells out the slots, reasons and last contact as text.
   */
  import { onMount } from "svelte";
  import type { DaemonHost } from "#lib/api/hostDaemons.ts";
  import { wsStatus } from "#lib/stores/ws-status.ts";
  import { formatDateTime } from "#lib/utils/format.ts";
  import { DangerIcon } from "#lib/verdict/tone-icons.ts";
  import Timestamp from "#lib/components/page/Timestamp.svelte";
  import { DAEMON_REASONS, daemonIndicator } from "./daemon-indicator.ts";

  let { host, variant = "row" }: { host: DaemonHost | undefined; variant?: "row" | "detail" } = $props();
  let now = $state(Date.now());
  onMount(() => {
    const timer = setInterval(() => (now = Date.now()), 5000);
    return () => clearInterval(timer);
  });
  const stale = $derived($wsStatus !== "open" || (!!host && host.health.presence_source !== "connection" && now - Date.parse(host.health.evaluated_at) > 45_000));
  const accessBlocked = $derived(
    !!host && host.access?.reason === "insecure_window_closed" && !stale && host.health.state !== "red"
      && (host.health.presence_source === "connection" || (!!host.health.heartbeat_at && now - Date.parse(host.health.heartbeat_at) < 45_000))
      && !host.health.reasons.includes("reconnecting"),
  );
  const view = $derived(host ? daemonIndicator({ state: host.health.state, reasons: host.health.reasons, stale, accessBlocked }) : null);
  const slots = $derived(host ? `${host.health.used_slots} of ${host.health.max_slots} slots in use` : "");
  const reasons = $derived(host ? (stale ? "live status unknown" : host.health.reasons.filter((r) => r !== "busy").map((r) => DAEMON_REASONS[r] ?? r).join(", ")) : "");
  const details = $derived(host && view
    ? `Daemon: ${view.label} · ${host.health.used_slots}/${host.health.max_slots} slots · ${stale ? "live status unknown" : host.health.reasons.map((r) => DAEMON_REASONS[r] ?? r).join(", ")} · Last contact: ${host.health.heartbeat_at ? formatDateTime(host.health.heartbeat_at) : "none yet"}`
    : "");
  const ink = $derived(view?.tone === "danger" ? "font-medium text-destructive" : view?.tone === "muted" || variant === "row" ? "text-muted-foreground" : "text-foreground");
</script>

{#if host?.enabled && view}
  {#if variant === "row"}
    <span
      class={`flex items-center gap-1.5 text-body-sm ${ink}`}
      role="img"
      aria-label={details}
      title={details}
      data-daemon-state={view.state}
      data-tone={view.tone ?? "plain"}
      data-variant="row"
    >
      {#if view.tone === "danger"}<DangerIcon class="h-[1em] w-[1em] shrink-0" aria-hidden="true" data-glyph="cross" />{/if}
      <span>Daemon · {view.label}</span>
    </span>
  {:else}
    <div class="text-body-sm" data-daemon-state={view.state} data-tone={view.tone ?? "plain"} data-variant="detail">
      <p class={`flex items-center gap-1.5 ${ink}`}>
        {#if view.tone === "danger"}<DangerIcon class="h-[1em] w-[1em] shrink-0" aria-hidden="true" data-glyph="cross" />{/if}
        <span>Daemon · {view.label}</span>
      </p>
      <p class="text-muted-foreground" data-testid="daemon-detail">
        {slots}{#if reasons}{" · "}{reasons}{/if}{" · "}last contact {#if host.health.heartbeat_at}<Timestamp value={host.health.heartbeat_at} compact />{:else}none yet{/if}
      </p>
    </div>
  {/if}
{/if}
