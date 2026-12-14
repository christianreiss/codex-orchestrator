<script lang="ts">
  import QuotaPolicyEditor from "./QuotaPolicyEditor.svelte";
  import { ENGINE_META, type Engine } from "#lib/constants/engines.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import * as Tabs from "#lib/components/ui/tabs/index.ts";
  import type { QuotaAdviceSettings } from "#lib/api/types.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { toast } from "svelte-sonner";
  import DraftGuard from "#lib/components/page/DraftGuard.svelte";
  import * as Select from "#lib/components/ui/select/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Label } from "#lib/components/ui/label/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import SectionCard from "#lib/components/engines/SettingGroup.svelte";
  import { quotaModeMutation, quotaModeQuery } from "#lib/api/settings.ts";
  import { resolve } from "$app/paths";

  type Props = { headingLevel?: 2 | 3 };
  let { headingLevel = 2 }: Props = $props();

  // Only engines switched on fleet-wide get a policy tab; a switched-off engine
  // is not part of the fleet (its stored policy is kept for a re-enable).
  const fleet = useFleetEngines();
  let picked = $state<Engine | null>(null);
  const policyEngine = $derived<Engine | undefined>(picked && $fleet.isEnabled(picked) ? picked : $fleet.enabled[0]);

  const query = quotaModeQuery();
  let lastSavedAt = $state<Date | null>(null);
  const mutation = quotaModeMutation({
    onSuccess: () => {
      lastSavedAt = new Date();
      toast.success("Quotas updated");
    },
    onError: (err) => toast.error(err.message),
  });

  type Mode = "hard" | "soft";
  let mode = $state<Mode>("hard");
  let limitPercent = $state<number>(95);
  let weekPartition = $state<string>("off");
  let advice = $state<QuotaAdviceSettings>({
    mode: "ask", high_usage_percent: 85, projected_usage_percent: 100,
    min_pressure_gap: 20, max_age_minutes: 30, remember_day: true,
  });
  let initialized = false;
  /** The settings the server holds; the form is dirty while it differs. */
  let saved = $state<string | null>(null);
  const draft = $derived(JSON.stringify({ mode, limitPercent: Number(limitPercent), weekPartition, advice }));
  const dirty = $derived(saved !== null && draft !== saved);

  $effect(() => {
    const d = query.data;
    if (!d || initialized) return;
    mode = d.hard_fail ? "hard" : "soft";
    limitPercent = d.limit_percent;
    weekPartition = String(d.week_partition);
    if (d.advice) advice = { ...d.advice };
    saved = JSON.stringify({ mode, limitPercent: Number(limitPercent), weekPartition, advice });
    initialized = true;
  });

  const labels: Record<Mode, string> = {
    hard: "Hard (reject over-quota)",
    soft: "Soft (allow with warning)",
  };

  function save() {
    const sent = draft;
    mutation.mutate({
      hard_fail: mode === "hard",
      limit_percent: Number(limitPercent),
      week_partition: weekPartition as "off" | "5" | "7",
      advice: { ...advice },
    }, { onSuccess: () => { saved = sent; } });
  }

  const status = $derived.by(() => {
    if (mutation.isPending) return "saving" as const;
    if (mutation.isError) return "error" as const;
    if (mutation.isSuccess && !dirty) return "saved" as const;
    return "idle" as const;
  });
</script>

<DraftGuard {dirty} />
<SectionCard
  id="quotas"
  title="Quotas"
  description="Quota limits for the fleet and provider recommendations at wrapper startup."
  {status}
  savedAt={dirty ? null : lastSavedAt}
  error={mutation.error?.message}
  {headingLevel}
>
  {#if dirty}<p role="status" class="text-body-sm text-muted-foreground">Unsaved changes</p>{/if}
  <div class="grid gap-3 sm:grid-cols-2">
    <div class="grid gap-1.5">
      <Label for="quota-mode">Enforcement mode</Label>
      <Select.Root type="single" value={mode} onValueChange={(v) => (mode = v as Mode)}>
        <Select.Trigger id="quota-mode">
          <Select.Value placeholder="Mode">{labels[mode]}</Select.Value>
        </Select.Trigger>
        <Select.Content>
          <Select.Item value="hard" label="Hard">Hard (reject over-quota)</Select.Item>
          <Select.Item value="soft" label="Soft">Soft (allow with warning)</Select.Item>
        </Select.Content>
      </Select.Root>
      <p class="text-body-sm text-muted-foreground">Hard: refuses Codex launches and server-side requests over the limit; Claude, Grok and Kimi hosts warn. Soft: everything launches and warns. VIP hosts only warn.</p>
    </div>

    <div class="grid gap-1.5">
      <Label for="quota-limit">Limit percent</Label>
      <Input
        id="quota-limit"
        type="number"
        min={50}
        max={100}
        bind:value={limitPercent}
      />
      <p class="text-body-sm text-muted-foreground">The fleet limit: warn or refuse once a quota window is this full. Each account's quota reserve lowers it, never below 50. Which account new work goes to, and how far each is used ("Prefer below", "Use up to"), is the <a class="text-primary underline underline-offset-2" href={`${resolve("accounts")}#account-policy`} data-testid="limits-account-policy-link">distribution policy under Accounts</a>.</p>
    </div>

    <div class="grid gap-1.5">
      <Label for="quota-week-partition">Week partition (Codex only)</Label>
      <Select.Root
        type="single"
        value={weekPartition}
        onValueChange={(v) => (weekPartition = v)}
      >
        <Select.Trigger id="quota-week-partition">
          <Select.Value placeholder="Partition">
            {weekPartition === "off" ? "Off" : weekPartition + "-day"}
          </Select.Value>
        </Select.Trigger>
        <Select.Content>
          <Select.Item value="off" label="Off">Off</Select.Item>
          <Select.Item value="5" label="5-day">5-day</Select.Item>
          <Select.Item value="7" label="7-day">7-day</Select.Item>
        </Select.Content>
      </Select.Root>
      <p class="text-body-sm text-muted-foreground">Splits the weekly allowance into 5 or 7 daily slices and shows a daily bar in cdx.</p>
    </div>
  </div>

  <div class="grid gap-3 border-t pt-4 sm:grid-cols-2">
    <div class="grid gap-1.5 sm:col-span-2">
      <Label for="quota-advice-mode">Provider recommendation</Label>
      <Select.Root type="single" value={advice.mode} onValueChange={(v) => (advice.mode = v as QuotaAdviceSettings["mode"])}>
        <Select.Trigger id="quota-advice-mode"><Select.Value>{advice.mode === "ask" ? "Interactive choice" : advice.mode === "hint" ? "Hint only" : "Off"}</Select.Value></Select.Trigger>
        <Select.Content>
          <Select.Item value="ask">Interactive choice</Select.Item>
          <Select.Item value="hint">Hint only</Select.Item>
          <Select.Item value="off">Off</Select.Item>
        </Select.Content>
      </Select.Root>
      <p class="text-body-sm text-muted-foreground">Compares provider usage and time until reset, for providers that report quota. Automated starts only show a hint. A switch opens a new session.</p>
    </div>
    <div class="grid gap-1.5">
      <Label for="advice-high">High usage (%)</Label>
      <Input class="max-w-xs" id="advice-high" type="number" min={1} max={100} step={1} bind:value={advice.high_usage_percent} />
    </div>
    <div class="grid gap-1.5">
      <Label for="advice-projected">Critical estimated usage at reset (%)</Label>
      <Input class="max-w-xs" id="advice-projected" type="number" min={100} max={500} step={1} bind:value={advice.projected_usage_percent} />
    </div>
    <div class="grid gap-1.5">
      <Label for="advice-gap">Minimum pressure difference (points)</Label>
      <Input class="max-w-xs" id="advice-gap" type="number" min={1} max={100} step={1} bind:value={advice.min_pressure_gap} />
      <p class="text-body-sm text-muted-foreground">100 pressure points means a threshold is reached. The alternative must stay below 100.</p>
    </div>
    <div class="grid gap-1.5">
      <Label for="advice-age">Maximum measurement age (minutes)</Label>
      <Input class="max-w-xs" id="advice-age" type="number" min={1} max={120} step={1} bind:value={advice.max_age_minutes} />
    </div>
    <div class="flex items-center gap-3 sm:col-span-2">
      <Switch id="advice-remember" checked={advice.remember_day} onCheckedChange={(v) => (advice.remember_day = v)} />
      <Label for="advice-remember">Allow remembering the provider until local midnight</Label>
    </div>
    <p class="text-body-sm text-muted-foreground sm:col-span-2">Each alias remembers its own choice on this computer. Use --quota-choice-reset to clear today’s choices for all four aliases.</p>
  </div>

  <div class="pt-2">
    <Button size="sm" onclick={save} disabled={query.isPending || query.isError || mutation.isPending || !dirty}>{mutation.isPending ? "Saving…" : "Save quotas"}</Button>
  </div>
</SectionCard>

<SectionCard id="quota-policy" title="Quota warnings and resume" description="Defaults for provider accounts; account overrides are edited under Accounts." {headingLevel}>
  {#if policyEngine}
    <Tabs.Root value={policyEngine} onValueChange={(value) => (picked = value as Engine)} class="flex flex-col gap-3">
      <div class="-m-1 max-w-full overflow-x-auto p-1">
        <Tabs.List class="w-max" aria-label="Engine quota policy">
          {#each $fleet.enabled as engine (engine)}
            <Tabs.Trigger value={engine} class="shrink-0">{ENGINE_META[engine].label}</Tabs.Trigger>
          {/each}
        </Tabs.List>
      </div>
      {#each $fleet.enabled as engine (engine)}
        <Tabs.Content value={engine} id={`quota-policy-${engine}`} class="scroll-mt-20">
          <QuotaPolicyEditor {engine} />
        </Tabs.Content>
      {/each}
    </Tabs.Root>
  {:else}
    <p class="text-body-sm text-muted-foreground">No engine is switched on. Turn one on under <a class="text-primary underline-offset-2 hover:underline" href={resolve("engines")}>Engines</a>.</p>
  {/if}
</SectionCard>
