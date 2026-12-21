<script lang="ts">
  /**
   * The host's identity and status in one strip (Direction C): state word, last contact, the
   * engines' readiness glyphs and the access state with its countdown. It states; the "What to
   * do" list below says what to change.
   */
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import Timestamp from "#lib/components/page/Timestamp.svelte";
  import { HOST_STATUS_PILL, hostEngines, hostLastSeen, hostLastSeenFallback, hostStatusKind, isInsecureWindowActive } from "#lib/api/hosts.ts";
  import type { HostDetail } from "#lib/api/types.ts";
  import EngineChips from "../EngineChips.svelte";
  import InsecureCountdown from "../InsecureCountdown.svelte";
  import StatusPill from "../StatusPill.svelte";

  let { host, now }: { host: HostDetail; now: number } = $props();
  const status = $derived(HOST_STATUS_PILL[hostStatusKind(host, now)]);
  const windowOpen = $derived(isInsecureWindowActive(host));
</script>

<div class="flex flex-wrap items-start gap-x-6 gap-y-2 rounded-md border bg-card px-3 py-2.5 text-body-sm" data-testid="host-status">
<dl class="grid flex-1 grid-cols-2 gap-x-6 gap-y-2 sm:flex sm:flex-wrap sm:items-start" aria-label="Host status">
  <div class="min-w-0">
    <dt class="text-caption text-muted-foreground">Status</dt>
    <dd class="mt-0.5"><StatusPill tone={status.tone} label={status.label} /></dd>
  </div>
  <div class="min-w-0">
    <dt class="text-caption text-muted-foreground">Last contact</dt>
    <dd class="mt-0.5"><Timestamp value={hostLastSeen(host)} fallback={hostLastSeenFallback(host)} /></dd>
  </div>
  <div class="col-span-2 min-w-0">
    <dt class="text-caption text-muted-foreground">Engines</dt>
    <dd class="mt-0.5 flex flex-wrap items-center gap-2">{#if hostEngines(host).length}<EngineChips {host} />{:else}<span class="text-muted-foreground">None assigned</span>{/if}</dd>
  </div>
  <div class="min-w-0">
    <dt class="text-caption text-muted-foreground">Access</dt>
    <dd class="mt-0.5">
      {#if host.secure}Trusted
      {:else if windowOpen}<InsecureCountdown plain until={host.insecure_enabled_until} />
      {:else}Closed until opened{/if}
    </dd>
  </div>
</dl>
<CopyButton value={host.fqdn} label="Copy FQDN" copiedLabel="Copied" variant="ghost" size="sm" class="self-center" toastMessage="FQDN copied" />
</div>
