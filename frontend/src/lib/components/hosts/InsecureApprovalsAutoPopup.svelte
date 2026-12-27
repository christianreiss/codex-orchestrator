<script lang="ts">
  import { onMount, onDestroy, untrack } from "svelte";
  import { browser } from "$app/env";
  import { page } from "$app/state";
  import { goto } from "$app/navigation";
  import { base } from "#lib/utils/base-path.ts";
  import type { Readable } from "svelte/store";
  import type { WsEvent } from "#lib/ws/client.ts";
  import { isActionableRequest } from "./access-requests";
  import { ghostCount, resolutions } from "#lib/stores/insecure-resolutions.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { AccessDesk } from "./access-desk.svelte.ts";
  import AccessSheet from "./AccessSheet.svelte";
  import InsecureApprovalsDialog from "./InsecureApprovalsDialog.svelte";
  import type { InsecureApprovalRequest } from "#lib/api/types.ts";

  /**
   * Owner of the access desk on every page.
   *
   * A host asking for access opens the box by itself (`InsecureApprovalsDialog`), with a short beep and,
   * for a tab in the background, a desktop notification: on a push, a refetch or already on the first
   * load. Not on the Overview, whose Needs you row lists the request with Allow and Deny in place (one
   * fact, one place; the beep still runs, and a request seen there does not open the box on the next
   * page), and not for an operator who may not answer.
   *
   * The Host access sheet (`AccessSheet`) opens when a component dispatches
   * `codex:open-insecure-approvals`, or for the address `?insecure=1`, the link of every access badge;
   * `?insecure=fleet` starts at the row for all hosts.
   */

  type Props = {
    events: Readable<WsEvent | null>;
  };
  let { events }: Props = $props();

  /** The box and the sheet are one desk, so at most one of them is open. */
  let view = $state<"box" | "sheet" | null>(null);
  let atFleet = $state(false);
  let hadPendingRequests = $state(false);
  // Compare identities, so replacing one request with another also opens the box.
  let lastSettledIds: Set<number> | null = null;

  const desk = new AccessDesk(() => view !== null, () => events);
  const approvals = desk.approvals;
  const canDecide = $derived($authStore.can("hosts.activate_insecure"));

  let now = $state(Date.now());
  const onOverview = $derived(page.url.pathname.replace(base, "") === "/dashboard");

  function isPending(r: InsecureApprovalRequest, at: number): boolean {
    if (r.status !== "pending") return false;
    const exp = r.expires_at ? Date.parse(r.expires_at) : NaN;
    return !Number.isFinite(exp) || exp > at;
  }
  const pending = $derived((approvals.data?.requests ?? []).filter((r) => isPending(r, now)));
  const pendingCount = $derived(pending.length);
  // A request only becomes actionable once the host is waiting. Resolved rows
  // can still be present in a cached read while the server refetch is in flight.
  const waiting = $derived(pending.filter((r) => isActionableRequest(r, now) && !$resolutions.has(r.id)));

  // Short cooldown so a backlog replay or burst of requests doesn't spam audio.
  let lastSoundAt = 0;
  const SOUND_COOLDOWN_MS = 2_000;

  function playBeep(): void {
    if (!browser) return;
    const now = Date.now();
    if (now - lastSoundAt < SOUND_COOLDOWN_MS) return;
    lastSoundAt = now;
    try {
      const AC =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AC) return;
      const ctx = new AC();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = 880;
      const t0 = ctx.currentTime;
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.exponentialRampToValueAtTime(0.25, t0 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.22);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(t0);
      osc.stop(t0 + 0.24);
      osc.onended = () => {
        try {
          void ctx.close();
        } catch {
          /* ignore */
        }
      };
    } catch {
      /* Audio is best-effort: pre-gesture autoplay rejection, no AudioContext, etc. */
    }
  }

  function maybeNotify(fqdn: string | undefined): void {
    if (!browser) return;
    if (typeof Notification === "undefined") return;
    if (Notification.permission !== "granted") return;
    if (!document.hidden) return;
    try {
      const n = new Notification("A host is asking for access", {
        body: fqdn ?? "Open the console to answer.",
        tag: "insecure-request",
      });
      n.onclick = () => {
        try {
          window.focus();
        } catch {
          /* ignore */
        }
        n.close();
      };
    } catch {
      /* ignore */
    }
  }

  // WS invalidation and polling both drive the same identity comparison.
  // Ignore failed/in-flight reads: only a settled queue can open or close it.
  $effect(() => {
    if (!approvals.isSuccess || approvals.isFetching) return;
    const prev = lastSettledIds;
    const incoming = waiting.filter((r) => !prev?.has(r.id));
    lastSettledIds = new Set(waiting.map((r) => r.id));
    if (incoming.length === 0 || !untrack(() => canDecide)) return;
    if (prev !== null) {
      playBeep();
      maybeNotify(incoming[incoming.length - 1]?.fqdn);
    }
    if (untrack(() => onOverview)) return;
    untrack(() => {
      view ??= "box";
      hadPendingRequests = true;
    });
  });

  // Once a queue has been shown, the box or the sheet closes when it is empty. A sheet that was opened
  // without a request stays.
  $effect(() => {
    if (view && pendingCount > 0) hadPendingRequests = true;
  });
  $effect(() => {
    if (!view || (view === "sheet" && !hadPendingRequests)) return;
    if (!approvals.isSuccess || approvals.isFetching) return;
    // The last answer finishes showing first.
    if (pendingCount === 0 && $ghostCount === 0) close();
  });

  function close(): void {
    view = null;
    hadPendingRequests = false;
    atFleet = false;
  }
  function openSheet(): void {
    view = "sheet";
    hadPendingRequests = false;
  }

  // The address is read here rather than by the Hosts page: a directly loaded link opens the sheet
  // whatever mounts first. The parameter goes afterwards, so a reload or Back does not reopen it.
  $effect(() => {
    const target = page.url.searchParams.get("insecure");
    if (target !== "1" && target !== "fleet") return;
    untrack(() => {
      atFleet = target === "fleet";
      openSheet();
      const url = new URL(page.url.href);
      url.searchParams.delete("insecure");
      void goto(url, { replace: true, reset: false });
    });
  });

  let unsubEvents: (() => void) | null = null;
  let manualOpenListener: ((e: Event) => void) | null = null;

  onMount(() => {
    if (!browser) return;
    const clock = setInterval(() => (now = Date.now()), 1000);

    // The push only wakes the query (the shared map invalidates it too); opening, beep and notification
    // belong to the effect above, so with and without a live connection the behaviour is the same.
    unsubEvents = events.subscribe((evt) => {
      if (!evt || evt.type !== "insecure.requested") return;
      void approvals.refetch?.();
    });

    manualOpenListener = openSheet;
    window.addEventListener("codex:open-insecure-approvals", manualOpenListener);
    return () => clearInterval(clock);
  });

  onDestroy(() => {
    unsubEvents?.();
    if (browser && manualOpenListener) {
      window.removeEventListener("codex:open-insecure-approvals", manualOpenListener);
    }
  });
</script>

<InsecureApprovalsDialog bind:open={() => view === "box", (value) => { if (!value && view === "box") close(); }} {desk} {canDecide} onManage={() => { atFleet = false; view = "sheet"; }} />
<AccessSheet bind:open={() => view === "sheet", (value) => { if (!value && view === "sheet") close(); }} {desk} {canDecide} {atFleet} />
