<script lang="ts">
  /**
   * How one engine's pool shares the work: one row per question with the saved answer in words. Who
   * decides, by which rule and up to which limit stands open; the rest is folded, its line says what is
   * on. A switch saves at once; a row's editor saves only what it shows, and its draft stays until then
   * (`dirty` lets the page ask before the engine changes). `#account-policy` lands here with the
   * strategy open.
   */
  import type { Snippet } from "svelte";
  import { untrack } from "svelte";
  import { slide } from "svelte/transition";
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import { accountsApi, accountsKeys, type AccountPolicy as Policy, type AccountPolicyChanges, type PolicySpread } from "#lib/api/accounts.ts";
  import { ENGINE_META, type Engine } from "#lib/constants/engines.ts";
  import { ChoiceCard } from "#lib/components/ui/choice-card/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { RangeSlider } from "#lib/components/ui/slider/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { DraftGuard, EditorForm, MoreOptions, notSaved, Panel, ReadOnly, SegmentedControl, SettingsGroup, SettingsRow } from "#lib/components/page/index.ts";
  import { scrollToAnchor } from "#lib/utils/anchor.ts";
  import { motionMs } from "#lib/utils/motion.ts";
  import { ceilingsFrom, policyAnswers, policyIssues, policyRest, usesCeilings, SPREAD_POINTS, SPREAD_WORDS, STRATEGY_OPTIONS } from "./account-policy";

  type Props = { engine: Engine; canManage: boolean; dirty?: boolean };
  let { engine, canManage, dirty = $bindable(false) }: Props = $props();

  const ANCHOR = "account-policy";
  const label = $derived(ENGINE_META[engine].label);
  const qc = useQueryClient();
  const query = createQuery(() => ({ queryKey: accountsKeys.policy(engine), queryFn: () => accountsApi.policy(engine) }));
  // Claude always moves running sessions; the other engines unless the operator turns it off.
  const always = $derived(engine === "claude");
  const live = createQuery(() => ({ queryKey: accountsKeys.liveSwitch(engine), queryFn: () => accountsApi.liveSwitch(engine), enabled: !always }));
  const policy = $derived(query.data?.mode ? query.data : null);
  const manual = $derived(policy?.mode === "manual");
  const answers = $derived(policy ? policyAnswers(policy) : null);

  /** What each row stores; a draft holds only the fields somebody changed. */
  const FIELDS = {
    mode: ["mode"], strategy: ["strategy"], band: ["spread"], limits: ["soft_ceiling", "hard_ceiling"], useUp: ["use_up_before_reset_hours"],
    dwell: ["min_dwell_minutes"], reserve: ["reserve_release_hours", "reserve_floor_percent"], pause: ["pause_after_seconds", "pause_hold_seconds"],
  } as const satisfies Record<string, ReadonlyArray<keyof AccountPolicyChanges>>;
  type Question = keyof typeof FIELDS;
  type Row = Question | "drain" | "live";
  let edits = $state<AccountPolicyChanges>({});
  const draft = $derived(policy ? { ...policy, ...edits } : null);
  const issues = $derived(draft ? policyIssues(draft) : {});
  const changed = (row: Question) => FIELDS[row].some((field) => edits[field] !== undefined && edits[field] !== policy?.[field]);
  const valid = (row: Question) => FIELDS[row].every((field) => !(field in issues));
  $effect(() => { dirty = (Object.keys(FIELDS) as Question[]).some(changed); });

  let open = $state<Partial<Record<Question, boolean>>>({});
  /** The rows always in sight; the others are folded. */
  const SHOWN = new Set<Row>(["mode", "strategy", "limits", "band"]);
  let restOpen = $state(false);
  const restChanged = $derived((Object.keys(FIELDS) as Question[]).some((row) => !SHOWN.has(row) && changed(row)));
  let pending = $state<Partial<Record<Row, boolean>>>({});
  let saved = $state<Partial<Record<Row, boolean>>>({});
  let failed = $state<Partial<Record<Row, unknown>>>({});

  function edit(row: Question, change: AccountPolicyChanges): void {
    edits = { ...edits, ...change };
    saved[row] = false;
    failed[row] = null;
  }
  function undo(row: Question): void {
    edits = Object.fromEntries(Object.entries(edits).filter(([field]) => !(FIELDS[row] as readonly string[]).includes(field)));
    failed[row] = null;
  }
  /** Sends a row's last change once more. */
  const again: Partial<Record<Row, () => void>> = {};
  async function store(row: Row, write: () => Promise<void>): Promise<void> {
    again[row] = () => void store(row, write);
    pending[row] = true; saved[row] = false; failed[row] = null;
    try { await write(); saved[row] = true; }
    catch (error) { failed[row] = error; if (!SHOWN.has(row)) restOpen = true; }
    finally { pending[row] = false; void qc.invalidateQueries({ queryKey: accountsKeys.all() }); }
  }
  const send = async (changes: AccountPolicyChanges) => { qc.setQueryData(accountsKeys.policy(engine), await accountsApi.setPolicy(engine, changes)); };
  /** The row's own fields; the pause durations travel with the switch they belong to. */
  const save = (row: Question) => store(row, async () => {
    await send({ ...(row === "pause" ? { pause: "on" as const } : {}), ...Object.fromEntries(FIELDS[row].map((field) => [field, draft?.[field]])) });
    undo(row);
  });
  const setPause = (on: boolean) => store("pause", () => send(on ? { pause: "on", pause_after_seconds: policy?.pause_after_seconds, pause_hold_seconds: policy?.pause_hold_seconds } : { pause: "off" }));
  const setDrain = (on: boolean) => store("drain", () => send({ auto_drain: on }));
  const setLive = (on: boolean) => store("live", async () => { qc.setQueryData(accountsKeys.liveSwitch(engine), await accountsApi.setLiveSwitch(engine, on)); });
  const report = (row: Row) => ({ pending: pending[row] ?? false, saved: saved[row] ?? false, error: failed[row] ? notSaved(failed[row]) : null, onRetry: () => again[row]?.() });

  // The link has done its work once the row is open: without the hash the same link works again.
  const linked = $derived(page.url.hash === `#${ANCHOR}` && policy !== null);
  $effect(() => {
    if (!linked) return;
    untrack(() => {
      open[manual ? "mode" : "strategy"] = true;
      scrollToAnchor(ANCHOR);
      void goto(`${page.url.pathname}${page.url.search}`, { replace: true, reset: false });
    });
  });
</script>

<DraftGuard {dirty} preserveOnSamePath />

{#snippet question(row: Question, name: string, value: string, saveLabel: string, body: Snippet, more: { description?: string; info?: Snippet; control?: Snippet } = {})}
  {#snippet editor()}
    <EditorForm label={name} {saveLabel} dirty={changed(row)} valid={valid(row)} pending={pending[row]} saved={saved[row]} error={failed[row]} onSave={() => void save(row)} onReset={() => undo(row)}>
      <fieldset class="min-w-0 space-y-4" disabled={pending[row]}>{@render body()}</fieldset>
    </EditorForm>
  {/snippet}
  <SettingsRow testId="policy-{row}" label={name} {value} {...more} dirty={changed(row)} bind:open={() => open[row] ?? false, (next) => (open[row] = next)} children={canManage ? editor : undefined} />
{/snippet}

{#snippet number(row: Question, field: "use_up_before_reset_hours" | "min_dwell_minutes" | "reserve_release_hours" | "reserve_floor_percent" | "pause_after_seconds" | "pause_hold_seconds", name: string, hint: string, min: number, max: number)}
  {@const id = `policy-${engine}-${field}`}
  <FormField {id} label={name} {hint} error={issues[field]}>
    {#snippet children(f)}
      <Input {id} class="w-24" type="number" {min} {max} step={1} required value={draft?.[field]} oninput={(event) => edit(row, { [field]: event.currentTarget.valueAsNumber })} aria-describedby={f.describedBy} aria-invalid={f.invalid} />
    {/snippet}
  </FormField>
{/snippet}

{#snippet modeEditor()}
  <div role="radiogroup" aria-label="Mode" class="grid gap-2 sm:grid-cols-2">
    <ChoiceCard size="sm" title="Automatic" description="New sessions and running ones go where the strategy sends them." checked={draft?.mode === "auto"} onSelect={() => edit("mode", { mode: "auto" })} />
    <ChoiceCard size="sm" title="Manual" description="Nothing moves on its own. New sessions start on the least used account." checked={draft?.mode === "manual"} onSelect={() => edit("mode", { mode: "manual" })} />
  </div>
{/snippet}
{#snippet strategyEditor()}
  <div role="radiogroup" aria-label="Strategy" class="grid gap-2 sm:grid-cols-3">
    {#each STRATEGY_OPTIONS as option (option.value)}
      <ChoiceCard size="sm" title={option.label} description={option.hint} checked={draft?.strategy === option.value} onSelect={() => edit("strategy", { strategy: option.value })} />
    {/each}
  </div>
{/snippet}
{#snippet strategyInfo()}
  {#each STRATEGY_OPTIONS as option (option.value)}<p><span class="font-medium">{option.label}:</span> {option.explanation}</p>{/each}
{/snippet}
{#snippet bandEditor()}
  <SegmentedControl label="Band" value={draft?.spread ?? "normal"} disabled={pending.band} onChange={(spread) => edit("band", { spread })}
    options={(Object.keys(SPREAD_WORDS) as PolicySpread[]).map((value) => ({ value, label: `${SPREAD_WORDS[value]}, ${SPREAD_POINTS[value]} points` }))} />
{/snippet}
{#snippet bandInfo()}<p>How far an account may be ahead of the least used one, in percentage points. A tighter band evens them out sooner and switches more often.</p>{/snippet}
{#snippet limitsEditor()}
  {#if draft}
    <!-- One track, two thumbs: "Prefer below" can never pass "Use up to" (D-19). -->
    <div class="max-w-xl space-y-1" role="group" aria-label="Limits per account">
      <p class="flex flex-wrap gap-x-5 text-body-sm" data-testid="policy-limit-values">
        <span><span class="text-muted-foreground">Prefer below</span> <span class="font-medium tabular-nums">{draft.soft_ceiling}%</span></span>
        <span><span class="text-muted-foreground">Use up to</span> <span class="font-medium tabular-nums">{draft.hard_ceiling}%</span></span>
      </p>
      <RangeSlider class="px-0" value={[draft.soft_ceiling, draft.hard_ceiling]} min={50} max={100} labels={["Prefer below", "Use up to"]} format={(value) => `${value}%`} scale={[50, 60, 70, 80, 90, 100]} disabled={pending.limits} onValueChange={(pair) => edit("limits", ceilingsFrom(pair))} />
      {#if issues.soft_ceiling || issues.hard_ceiling}<p class="text-body-sm text-destructive" role="alert">{issues.soft_ceiling ?? issues.hard_ceiling}</p>{/if}
    </div>
  {/if}
{/snippet}
{#snippet limitsInfo()}<p>New work goes to accounts below the first value. Only when every account is past it does work go on, up to the second.</p>{/snippet}
{#snippet useUpEditor()}{@render number("useUp", "use_up_before_reset_hours", "Hours before the reset", "0 to 72; 0 turns it off.", 0, 72)}{/snippet}
{#snippet useUpInfo()}<p>An account this close to its reset goes before accounts that reset later: up to {(policy?.hard_ceiling ?? 100) - 5}% while another one has room, up to {policy?.hard_ceiling ?? 100}% when none has.</p>{/snippet}
{#snippet dwellEditor()}{@render number("dwell", "min_dwell_minutes", "Minutes", "0 to 240.", 0, 240)}{/snippet}
{#snippet dwellInfo()}<p>How long sessions keep an account after a switch. Each switch rebuilds the prompt cache.</p>{/snippet}
{#snippet reserveEditor()}
  <div class="grid gap-4 sm:grid-cols-2">
    {#if policy?.reserve_release_hours !== undefined}{@render number("reserve", "reserve_release_hours", "Hours before the reset", "0 to 72; 0 keeps the whole reserve until the reset.", 0, 72)}{/if}
    {#if policy?.reserve_floor_percent !== undefined}{@render number("reserve", "reserve_floor_percent", "Points that always stay", "0 to 20; a reserve this small is not released at all.", 0, 20)}{/if}
  </div>
{/snippet}
{#snippet reserveInfo()}
  <p>The reserve is the share of an account kept for your own use, such as the provider's web chat. You set it in the account's menu under Quota policy.</p>
  <p>Before a weekly reset it shrinks step by step, so what you have not used goes to the fleet instead of expiring.</p>
{/snippet}
{#snippet pauseEditor()}
  <div class="grid gap-4 sm:grid-cols-2">
    {@render number("pause", "pause_after_seconds", "Wait for a natural gap first (seconds)", "0 to 3600; an account at its limit is not waited for.", 0, 3600)}
    {@render number("pause", "pause_hold_seconds", "Hold a session at most (seconds)", "30 to 300; then all go on and the switch is tried later.", 30, 300)}
  </div>
{/snippet}
{#snippet pauseInfo()}
  <p>A switch needs a moment when no session of that user on that host talks to the model, which can take hours. When on, the sessions wait at their next step, the account changes, and they go on.</p>
  <p>With cxx 0.9.222 a switch applies at once, also mid-turn; older wrappers need the gap or the pause. Sessions started before this existed cannot be paused.</p>
{/snippet}
{#snippet pauseSwitch()}<Switch bind:checked={() => policy?.pause === "on", () => {}} disabled={!canManage || pending.pause} aria-label="Pause sessions for a switch" onCheckedChange={(on) => void setPause(on)} />{/snippet}

{#snippet rest(policy: Policy, answers: ReturnType<typeof policyAnswers>)}
  {#if !manual}
    <div class="divide-y" transition:slide={{ duration: motionMs(180) }}>
      {#if policy.strategy === "reset_aware" && policy.use_up_before_reset_hours !== undefined}
        {@render question("useUp", "Go past “Prefer below” near a reset", answers.useUp, "Save hours", useUpEditor, { description: "So that an account's weekly quota does not expire unused.", info: useUpInfo })}
      {/if}
      {@render question("dwell", "Stay after a switch", answers.dwell, "Save minutes", dwellEditor, { info: dwellInfo })}
    </div>
  {/if}
  {#if policy.reserve_release_hours !== undefined || policy.reserve_floor_percent !== undefined}
    {@render question("reserve", "Hand your reserve to the fleet", answers.reserve, "Save release", reserveEditor, { description: "What you left unused would expire at the weekly reset.", info: reserveInfo })}
  {/if}
  {#if always && policy.pause !== undefined}
    <SettingsRow testId="policy-pause" label="Pause sessions for a switch" description={answers.pause} info={pauseInfo} control={pauseSwitch}
      expandable={canManage && policy.pause === "on"} dirty={changed("pause")} {...report("pause")} error={open.pause ? null : report("pause").error} bind:open={() => open.pause ?? false, (next) => (open.pause = next)}>
      {#if policy.pause === "on"}
        <EditorForm label="Pause sessions for a switch" saveLabel="Save durations" dirty={changed("pause")} valid={valid("pause")} pending={pending.pause} saved={saved.pause} error={failed.pause} onSave={() => void save("pause")} onReset={() => undo("pause")}>
          <fieldset class="min-w-0" disabled={pending.pause}>{@render pauseEditor()}</fieldset>
        </EditorForm>
      {/if}
    </SettingsRow>
  {/if}
  {#if always && policy.auto_drain !== undefined}
    <SettingsRow testId="policy-drain" label="Move running sessions to an expiring account" description="Sessions move over by themselves 24 h before the weekly reset, up to 100%." {...report("drain")}>
      {#snippet note()}{#if manual}<p class="text-body-sm text-muted-foreground">{policy.auto_drain ? "On, but inactive: it" : "It"} needs the automatic mode.</p>{/if}{/snippet}
      {#snippet control()}<Switch bind:checked={() => policy.auto_drain === true, () => {}} disabled={!canManage || pending.drain || manual} aria-label="Move running sessions to an expiring account" onCheckedChange={(on) => void setDrain(on)} />{/snippet}
    </SettingsRow>
  {/if}
  {#if !always && live.data?.live_switch !== undefined}
    <SettingsRow testId="policy-live" label="Live switching" description="Running sessions move to another account without a restart." {...report("live")}>
      {#snippet info()}
        <p>Needs cxx 0.9.222 or newer: Codex with its receiver attached, Grok, Kimi. When off, or with an older wrapper, the account changes at the next launch.</p>
        <p>A move that needs a restart happens only when the account cannot carry on or somebody asks. Not yet verified with two real accounts here.</p>
      {/snippet}
      {#snippet control()}<Switch bind:checked={() => live.data?.live_switch === true, () => {}} disabled={!canManage || pending.live} aria-label="Live switching" onCheckedChange={(on) => void setLive(on)} />{/snippet}
    </SettingsRow>
  {/if}
  <SettingsRow label="Fleet-wide quota limit" description="From where sessions are warned or refused, whatever the account." value="Usage limits" href={`${resolve("limits")}#quotas`} />
{/snippet}

{#if policy || query.isPending || query.isError}
  <div id={ANCHOR} class="scroll-mt-20 space-y-2">
    <SettingsGroup
      title="How work is shared"
      loading={query.isPending && "Loading how work is shared"}
      failed={query.isError && !policy ? { message: `Could not load the ${label} policy: ${query.error.message}`, cause: query.error, onRetry: () => void query.refetch(), retryLabel: "Retry policy" } : null}
    >
      {#if policy && answers}
        {#if !canManage}<div class="px-4 py-3"><ReadOnly needs="auth.manage" /></div>{/if}
        {@render question("mode", "Mode", answers.mode, "Save mode", modeEditor)}
        {#if !manual}
          <div class="divide-y" transition:slide={{ duration: motionMs(180) }}>
            {@render question("strategy", "Strategy", answers.strategy, "Save strategy", strategyEditor, { description: open.strategy ? undefined : answers.strategyHint, info: strategyInfo })}
            {#if usesCeilings(policy.strategy)}{@render question("limits", "Limits per account", answers.limits, "Save limits", limitsEditor, { info: limitsInfo })}
            {:else}{@render question("band", "Band", answers.band, "Save band", bandEditor, { info: bandInfo })}{/if}
          </div>
        {/if}
      {/if}
    </SettingsGroup>
    {#if policy && answers}
      <MoreOptions bind:open={restOpen} summary={restChanged ? "Unsaved changes" : policyRest(policy, live.data?.live_switch === true)} testId="policy-more">
        <Panel>{@render rest(policy, answers)}</Panel>
      </MoreOptions>
    {/if}
  </div>
{/if}
