<script lang="ts">
  /**
   * "Allow domain" on a request. It is a wider act than one host, so before the click it says how wide: the
   * domain it writes, how many waiting requests it answers, and whether it ever ends.
   */
  import { Button } from "#lib/components/ui/button/index.ts";
  import * as Popover from "#lib/components/ui/popover/index.ts";
  import { ACCESS_ALLOW_MINUTES, domainAllowLabel, domainConfirmLabel } from "./access-decision.ts";
  import DurationPicker from "./DurationPicker.svelte";

  type Props = {
    /** The parent domain that will be allowed, as computed by the caller. */
    domain: string;
    /** How many waiting requests this answers, this one included. */
    coveredCount: number;
    disabled?: boolean;
    onConfirm: (options: { duration_minutes: number; permanent: boolean }) => void | Promise<void>;
  };
  let { domain, coveredCount, disabled = false, onConfirm }: Props = $props();

  const MIN = 5;
  const MAX = 480;
  let open = $state(false);
  let value = $state<number | null>(ACCESS_ALLOW_MINUTES);
  let permanent = $state(false);
  let busy = $state(false);
  $effect(() => { if (open) { value = ACCESS_ALLOW_MINUTES; permanent = false; } });
  const minutes = $derived(typeof value === "number" && Number.isFinite(value) && value >= MIN && value <= MAX ? Math.trunc(value) : null);

  async function apply(): Promise<void> {
    if (busy || (minutes === null && !permanent)) return;
    busy = true;
    try { await onConfirm({ duration_minutes: minutes ?? ACCESS_ALLOW_MINUTES, permanent }); open = false; }
    finally { busy = false; }
  }
</script>

<Popover.Root bind:open>
  <Popover.Trigger>
    {#snippet child({ props })}
      <!-- Names what it opens and for how long (C-5); the length can be changed before it applies. -->
      <Button {...props} variant="ghost" size="sm" {disabled} class="h-auto min-h-8 max-w-full py-1"><span class="min-w-0 text-left [overflow-wrap:anywhere]">{domainAllowLabel(domain, coveredCount)}</span></Button>
    {/snippet}
  </Popover.Trigger>
  <Popover.Content class="w-80" align="start">
    <form class="space-y-3" novalidate onsubmit={(event) => { event.preventDefault(); void apply(); }}>
      <div>
        <p class="text-body font-semibold">Allow <span class="break-all font-mono">*.{domain}</span></p>
        <p class="text-body-sm text-muted-foreground">Every host in this domain gets in without asking.{coveredCount > 1 ? ` Answers ${coveredCount} waiting requests.` : ""}</p>
      </div>
      <DurationPicker bind:value min={MIN} max={MAX} other={permanent} onpick={() => (permanent = false)}>
        {#snippet more()}<Button size="sm" variant={permanent ? "secondary" : "outline"} aria-pressed={permanent} class="px-2.5" onclick={() => (permanent = !permanent)}>No end</Button>{/snippet}
      </DurationPicker>
      {#if permanent}<p class="text-body-sm text-muted-foreground">Until somebody removes it or closes all access.</p>
      {:else if minutes === null}<p class="text-body-sm text-destructive">Enter {MIN} to {MAX} minutes.</p>{/if}
      <div class="flex justify-end gap-2">
        <Button variant="ghost" size="sm" onclick={() => (open = false)} disabled={busy}>Cancel</Button>
        <Button type="submit" size="sm" disabled={busy || (minutes === null && !permanent)}>{busy ? "Working…" : domainConfirmLabel(minutes ?? ACCESS_ALLOW_MINUTES, permanent)}</Button>
      </div>
    </form>
  </Popover.Content>
</Popover.Root>
