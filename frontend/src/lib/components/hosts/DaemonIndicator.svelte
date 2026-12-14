<script lang="ts">
  /**
   * A host's daemon in words (daemon-indicator.ts): Ready is plain text, a state that settles by
   * itself (busy, reconnecting, installing, access closed) is muted, and only a fault the operator
   * has to fix keeps the danger glyph and tone (operator rule C1, contract rule `engine_dot`).
   */
  import { formatDateTime } from "#lib/utils/format.ts";
  import { onMount } from "svelte";
  import type { DaemonHost } from "#lib/api/hostDaemons.ts";
  import { wsStatus } from "#lib/stores/ws-status.ts";
  import { DangerIcon } from "#lib/verdict/tone-icons.ts";
  import { DAEMON_REASONS, daemonIndicator } from "./daemon-indicator.ts";

  let { host }: { host: DaemonHost | undefined } = $props();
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
  const details = $derived(host && view
    ? `Daemon: ${view.label} · ${host.health.used_slots}/${host.health.max_slots} slots · ${stale ? "live status unknown" : host.health.reasons.map((r) => DAEMON_REASONS[r] ?? r).join(", ")} · Last contact: ${host.health.heartbeat_at ? formatDateTime(host.health.heartbeat_at) : "none yet"}`
    : "");
</script>

{#if host?.enabled && view}
  <span
    class={`inline-flex items-center gap-1.5 text-body-sm ${view.tone === "danger" ? "font-medium text-destructive" : view.tone === "muted" ? "text-muted-foreground" : ""}`}
    role="img"
    aria-label={details}
    title={details}
    data-daemon-state={view.state}
    data-tone={view.tone ?? "plain"}
  >
    {#if view.tone === "danger"}<DangerIcon class="h-[1em] w-[1em] shrink-0" aria-hidden="true" data-glyph="cross" />{/if}
    <span>Daemon · {view.label}</span>
  </span>
{/if}
