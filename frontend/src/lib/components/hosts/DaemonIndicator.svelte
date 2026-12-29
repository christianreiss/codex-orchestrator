<script lang="ts">
  /**
   * Can agents be started on this host from here? In words (daemon-indicator.ts).
   *
   * In the Hosts list (`row`) only the exception shows: ready is the normal case and says nothing. The
   * host page (`detail`) always names the state, how many places are taken, why it is limited and, once
   * the service is gone, when it was last there: "reconnecting" may be seconds or days.
   */
  import { onMount } from "svelte";
  import type { DaemonHost } from "#lib/api/hostDaemons.ts";
  import { wsStatus } from "#lib/stores/ws-status.ts";
  import { DangerIcon } from "#lib/verdict/tone-icons.ts";
  import { Timestamp } from "#lib/components/page/index.ts";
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
  const view = $derived(host ? daemonIndicator({ state: host.health.state, reasons: host.health.reasons, stale, accessBlocked, hostOnline: host.host_online }) : null);
  const why = $derived(host ? (stale ? "live status unknown" : host.health.reasons.filter((r) => r !== "busy" && !(accessBlocked && r === "insecure_window_closed")).map((r) => DAEMON_REASONS[r] ?? r).join(", ")) : "");
  const lastThere = $derived(host && host.health.reasons.some((r) => r === "reconnecting" || r === "heartbeat_expired") ? host.health.heartbeat_at : null);
  const ink = $derived(view?.tone === "danger" ? "font-medium text-destructive" : "text-muted-foreground");
</script>

{#if host?.enabled && view && (variant === "detail" || view.tone)}
  <span class="flex items-start gap-1.5 text-body-sm {ink}" data-daemon-state={view.state} data-tone={view.tone ?? "plain"} data-variant={variant} title={variant === "row" && why ? why : undefined}>
    {#if view.tone === "danger"}<DangerIcon class="mt-[0.2em] h-[1em] w-[1em] shrink-0" aria-hidden="true" data-glyph="cross" />{/if}
    <span>Remote starts {view.label}{#if variant === "detail"}{why ? `: ${why}` : ""}{#if lastThere}, last connected <Timestamp value={lastThere} live />{/if}<span class="text-muted-foreground" data-testid="daemon-detail">, {host.health.used_slots} of {host.health.max_slots} running</span>{/if}</span>
  </span>
{/if}
