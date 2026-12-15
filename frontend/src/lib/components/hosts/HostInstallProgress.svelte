<script lang="ts">
  import { formatDateTime } from "#lib/utils/format.ts";
  import { LiveSteps, stepsFromMilestones } from "#lib/components/page/index.ts";
  /**
   * What happens after a host is registered: the installer command, and a
   * live three-step timeline (`LiveSteps`) of the install actually landing.
   *
   * Shared by the Hosts page sheet and the setup wizard. Polls the host detail
   * every 5 s while mounted and unfinished (WS `host.updated` invalidates it
   * too); unmounting — closing the sheet, leaving the step — ends the poll.
   *
   * Recovery stays on the same host: a used-but-unsynced or expired token is
   * re-minted through the host's installer endpoint, never by registering a
   * second host.
   */
  import { onMount, untrack } from "svelte";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import RefreshCw from "@lucide/svelte/icons/refresh-cw";
  import KeyRound from "@lucide/svelte/icons/key-round";
  import { Alert, AlertDescription, AlertTitle } from "#lib/components/ui/alert/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { ReadonlyCodeBlock } from "#lib/components/ui/code-block/index.ts";
  import SeedAuthDialog from "./SeedAuthDialog.svelte";
  import { createMintInstallerMutation, hostDetailQuery, hostEngines } from "#lib/api/hosts.ts";
  import { setupStatusQuery } from "#lib/api/setup.ts";
  import { autoCopyText } from "#lib/utils/clipboard.ts";
  import { engineLabel } from "#lib/constants/engines.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import type { AuthEngine } from "#lib/api/auth.ts";
  import type { HostDetail, InstallerInfo } from "#lib/api/types.ts";

  type Props = {
    hostId: number;
    fqdn: string;
    /** The installer from the register response; replaced on re-mint. */
    installer: InstallerInfo;
    /** Engines requested at registration, until the detail query lands. */
    engines?: string[];
  };

  let { hostId, fqdn, installer, engines: requestedEngines = [] }: Props = $props();

  const qc = useQueryClient();

  function syncedAt(host: HostDetail | undefined): string | null {
    return host?.last_refresh || host?.claude_last_refresh || host?.grok_last_refresh || host?.kimi_last_refresh || null;
  }

  // The host is fixed for this instance; containers remount for a new one.
  const detail = hostDetailQuery(
    untrack(() => hostId),
  );
  const setup = setupStatusQuery();
  const mint = createMintInstallerMutation(qc);
  const fleet = useFleetEngines();

  let reminted = $state<InstallerInfo | null>(null);
  let seedOpen = $state(false);
  let now = $state(Date.now());

  onMount(() => {
    const timer = window.setInterval(() => (now = Date.now()), 15_000);
    return () => window.clearInterval(timer);
  });

  const host = $derived(detail.data?.host);
  const current = $derived(reminted ?? installer);
  // A re-mint here wins until the detail refetch catches up; otherwise the
  // detail row tracks the newest token, including re-mints made elsewhere.
  const expiresAt = $derived(
    reminted?.expires_at ?? host?.installer_expires_at ?? installer.expires_at ?? null,
  );
  const expired = $derived(expiresAt !== null && Date.parse(expiresAt) <= now);
  const usedAt = $derived(host?.installer_used_at ?? null);
  const installedAt = $derived(host?.last_cron_check ?? null);
  const synced = $derived(syncedAt(host));
  const canRemint = $derived(!synced && (Boolean(usedAt) || expired));

  const engines = $derived(host ? hostEngines(host) : requestedEngines);
  const missingAuth = $derived.by((): AuthEngine[] => {
    const canonical = setup.data?.canonical_auth;
    if (!canonical) return [];
    return engines.filter(
      (engine): engine is AuthEngine =>
        (engine === "codex" || engine === "claude" || engine === "grok" || engine === "kimi") &&
        !canonical[engine] &&
        $fleet.isEnabled(engine),
    );
  });

  // The install lands in three milestones; the first one not yet reached is
  // the one being waited on.
  const steps = $derived(
    stepsFromMilestones([
      { id: "fetched", label: "Installer fetched", at: usedAt, hint: "Run the command above on the host." },
      { id: "installed", label: "Wrapper installed", at: installedAt, hint: "The installer reports in once the wrapper is in place." },
      { id: "synced", label: "First sync", at: synced, hint: "Happens the first time the wrapper fetches credentials." },
    ]),
  );

  async function remint(): Promise<void> {
    try {
      const res = await mint.mutateAsync({ id: hostId });
      reminted = res.installer;
      now = Date.now();
      await autoCopyText(res.installer.command, "New installer command copied", "New installer minted");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not mint a new installer");
    }
  }
</script>

<div class="space-y-4">
  {#if expired && !usedAt}
    <Alert variant="warning">
      <AlertTitle>This installer command has expired</AlertTitle>
      <AlertDescription>Mint a new one for the same host below; nothing else changes.</AlertDescription>
    </Alert>
  {/if}

  <ReadonlyCodeBlock
    label="Run this on {fqdn}"
    value={current.command}
    wrap
    rows={3}
    expiresAt={expiresAt ? formatDateTime(expiresAt) : undefined}
  />
  <p class="text-body-sm text-muted-foreground">
    It installs the wrapper with this host's address and API key built in. The command works
    once and expires.
  </p>

  <LiveSteps {steps} label="Install progress" ready={detail.data !== undefined} />

  <p class="text-body-sm text-muted-foreground" aria-live="polite">
    {#if synced}
      {fqdn} is set up and syncing.
    {:else if detail.isError}
      Could not check progress: {detail.error.message}
    {:else}
      Checking every few seconds while this is open.
    {/if}
  </p>

  {#if missingAuth.length > 0 || canRemint}
    <div class="flex flex-wrap gap-2">
      {#if missingAuth.length > 0}
        <Button variant="outline" size="sm" onclick={() => (seedOpen = true)}>
          <KeyRound class="h-4 w-4" />
          Seed {engineLabel(missingAuth[0])} credentials
        </Button>
      {/if}
      {#if canRemint}
        <Button variant="outline" size="sm" onclick={remint} disabled={mint.isPending}>
          <RefreshCw class="h-4 w-4" />
          {mint.isPending ? "Minting…" : "Re-mint installer"}
        </Button>
      {/if}
    </div>
    {#if missingAuth.length > 0}
      <p class="text-body-sm text-muted-foreground">
        The fleet has no {missingAuth.map(engineLabel).join(" or ")}
        credentials yet, so the host cannot sync until they are seeded.
      </p>
    {/if}
  {/if}
</div>

<SeedAuthDialog bind:open={seedOpen} defaultEngine={missingAuth[0] ?? "codex"} />
