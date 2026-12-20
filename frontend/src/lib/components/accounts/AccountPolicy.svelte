<script lang="ts">
  /**
   * Distribution policy of one engine's account pool: when the fleet moves work between accounts.
   * Saved explicitly (INT-3): the draft stays until the server confirms, and a background refresh
   * never overwrites unsaved edits. At a glance the saved policy is one row of label/value pairs right
   * under the engine's figures (2026-12-16); the form opens in a sheet on "Edit policy" (or a link to
   * #account-policy), and closing it with edits asks before they are discarded.
   */
  import { page } from "$app/state";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { untrack } from "svelte";
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { accountsApi, accountsKeys, type AccountPolicy, type PolicySpread } from "#lib/api/accounts.ts";
  import { ENGINE_META, type Engine } from "#lib/constants/engines.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { ChoiceCard } from "#lib/components/ui/choice-card/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { RangeSlider } from "#lib/components/ui/slider/index.ts";
  import { DraftGuard, SaveState } from "#lib/components/page/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { Skeleton } from "#lib/components/ui/skeleton/index.ts";
  import SegmentedControl from "#lib/components/page/SegmentedControl.svelte";
  import { ceilingsFrom, policyFactPairs, policyFacts, policyIssues, usesCeilings, SPREAD_POINTS, STRATEGY_OPTIONS } from "./account-policy";

  const MODE_OPTIONS = [
    { value: "auto", label: "Automatic", explanation: "The server picks the account for new sessions and requests a switch when the strategy says so." },
    { value: "manual", label: "Manual", explanation: "Nothing switches on its own. New sessions still start on the account with the most headroom; moving a running scope is an explicit action (Where sessions run, or the account-switch skill)." },
  ] as const;

  type Props = { engine: Engine; canManage: boolean };
  let { engine, canManage }: Props = $props();

  const qc = useQueryClient();
  const query = createQuery(() => {
    const e = engine;
    return { queryKey: accountsKeys.policy(e), queryFn: () => accountsApi.policy(e) };
  });
  // Claude always switches running sessions; Codex, Grok and Kimi unless the operator turns
  // live switching off (default on since 2026-11-30; not verified with two real accounts here).
  const always = $derived(engine === "claude");
  const liveQuery = createQuery(() => {
    const e = engine;
    return { queryKey: accountsKeys.liveSwitch(e), queryFn: () => accountsApi.liveSwitch(e), enabled: e !== "claude" };
  });
  let liveDraft = $state<boolean | null>(null);
  let liveBaseline = $state<boolean | null>(null);
  const live = $derived(always || liveBaseline === true);

  let draft = $state<AccountPolicy | null>(null);
  let baseline = $state("");
  let saved = $state(false);
  const liveDirty = $derived(!always && liveDraft !== null && liveDraft !== liveBaseline);
  const dirty = $derived((draft !== null && JSON.stringify(draft) !== baseline) || liveDirty);
  // Pause rounds hold sessions at their hooks: only Claude's wrapper has them, once the server knows them.
  const pausable = $derived(always && draft?.pause !== undefined);
  // Auto-drain before the weekly reset: Claude only, once the server knows it.
  const autoDrainable = $derived(always && draft?.auto_drain !== undefined);

  // Adopt the server value, but never over unsaved edits. Never read `draft` here: the effect
  // would depend on the object it just wrote and rerun forever (effect_update_depth_exceeded),
  // which froze the whole Accounts page after its first render.
  $effect(() => {
    const server = query.data;
    if (!server || untrack(() => dirty)) return;
    const next = { ...server };
    draft = next;
    baseline = JSON.stringify(next);
  });

  $effect(() => {
    const server = liveQuery.data;
    if (!server || untrack(() => liveDirty)) return;
    liveDraft = server.live_switch;
    liveBaseline = server.live_switch;
  });

  const issues = $derived(draft ? policyIssues(draft) : {});
  const hasIssues = $derived(Object.keys(issues).length > 0);

  const save = createMutation(() => ({
    mutationFn: async () => {
      if (liveDirty && liveDraft !== null) {
        const stored = await accountsApi.setLiveSwitch(engine, liveDraft);
        liveBaseline = stored.live_switch;
        liveDraft = stored.live_switch;
        qc.setQueryData(accountsKeys.liveSwitch(engine), stored);
      }
      const d = draft!;
      // Only what the chosen mode shows: a hidden, half-edited field must not fail the save.
      // Pausing is its own choice and applies in both modes; its durations are sent only while it is on.
      const pausing = !pausable ? {} : d.pause === "on" ? { pause: "on" as const, pause_after_seconds: d.pause_after_seconds, pause_hold_seconds: d.pause_hold_seconds } : { pause: "off" as const };
      const autoDrain = autoDrainable ? { auto_drain: d.auto_drain === true } : {};
      const release = {
        ...(d.reserve_release_hours !== undefined ? { reserve_release_hours: d.reserve_release_hours } : {}),
        ...(d.reserve_floor_percent !== undefined ? { reserve_floor_percent: d.reserve_floor_percent } : {}),
      };
      if (d.mode === "manual") return accountsApi.setPolicy(engine, { mode: "manual", ...pausing, ...autoDrain, ...release });
      return accountsApi.setPolicy(engine, {
        ...pausing,
        ...autoDrain,
        ...release,
        mode: "auto",
        strategy: d.strategy,
        min_dwell_minutes: d.min_dwell_minutes,
        ...(usesCeilings(d.strategy) ? { soft_ceiling: d.soft_ceiling, hard_ceiling: d.hard_ceiling } : { spread: d.spread }),
        ...(d.strategy === "reset_aware" && d.use_up_before_reset_hours !== undefined ? { use_up_before_reset_hours: d.use_up_before_reset_hours } : {}),
      });
    },
    onSuccess: (policy) => {
      draft = { ...policy };
      baseline = JSON.stringify(draft);
      saved = true;
      qc.setQueryData(accountsKeys.policy(engine), policy);
    },
    onSettled: () => { void qc.invalidateQueries({ queryKey: accountsKeys.all() }); },
  }));
  function submit(event: SubmitEvent) {
    event.preventDefault();
    if (!draft || hasIssues) return;
    saved = false;
    save.mutate();
  }
  const edit = (change: Partial<AccountPolicy>) => { if (draft) { draft = { ...draft, ...change }; saved = false; save.reset(); } };
  const prefix = $derived(`policy-${engine}`);
  let open = $state(false);
  let confirmDiscard = $state(false);
  // A link to the form (the pace panel's "Change the distribution policy") opens it.
  $effect(() => { if (page.url.hash === "#account-policy") open = true; });
  /** Leave the sheet; the hash goes too, so the same link opens it again. */
  function close(): void {
    open = false;
    if (page.url.hash === "#account-policy") void goto(`${page.url.pathname}${page.url.search}`, { replace: true, reset: false });
  }
  function requestOpen(next: boolean): void {
    if (next) { open = true; return; }
    if (dirty) { confirmDiscard = true; return; }
    close();
  }
  function discard(): void {
    const server = query.data;
    if (server) { draft = { ...server }; baseline = JSON.stringify(draft); }
    liveDraft = liveBaseline;
    save.reset();
    saved = false;
    confirmDiscard = false;
    close();
  }
  // Auto-drain starts only under the automatic mode, so a stored "on" under Manual does nothing.
  const autoDrainWord = (policy: AccountPolicy): string | null =>
    !always || policy.auto_drain === undefined ? null : policy.auto_drain ? (policy.mode === "manual" ? "On (inactive under Manual)" : "On") : "Off";
  const facts = $derived(query.data ? [
    ...policyFacts(query.data),
    ...(!always && liveBaseline !== null ? [liveBaseline ? "Live switching on" : "Live switching off"] : []),
    ...(autoDrainWord(query.data) ? [`Auto-drain ${autoDrainWord(query.data)!.replace(/^O/, "o")}`] : []),
  ] : []);
  const pairs = $derived(query.data ? [
    ...policyFactPairs(query.data),
    ...(!always && liveBaseline !== null ? [{ label: "Live switching", value: liveBaseline ? "On" : "Off", hint: undefined }] : []),
    ...(autoDrainWord(query.data) ? [{ label: "Auto-drain", value: autoDrainWord(query.data)!, hint: "Drains an account to 100 % in the 24 h before its weekly reset." }] : []),
  ] : []);
  const label = $derived(ENGINE_META[engine].label);
</script>

<DraftGuard {dirty} preserveOnSamePath />

<!-- At a glance the saved policy as label/value pairs; the form in a sheet. -->
<div id="account-policy" class="flex scroll-mt-20 flex-wrap items-center gap-x-5 gap-y-2 text-body-sm" data-testid="policy-bar" aria-labelledby={`${prefix}-title`}>
  <span id={`${prefix}-title`} class="font-medium">Distribution policy</span>
  {#if query.isError && !query.data}
    <span class="text-destructive" role="alert">Could not load the {label} policy: {query.error.message}</span>
    <Button variant="outline" size="sm" onclick={() => query.refetch()}>Retry policy</Button>
  {:else if !query.data}
    <span class="flex gap-3" role="status" aria-label="Loading the distribution policy">
      {#each [16, 24, 20, 14] as width, i (i)}<Skeleton class="h-4" style="width: {width / 4}rem" />{/each}
    </span>
  {:else}
    <p class="sr-only" data-testid="policy-summary">Saved policy: {facts.join(" · ")}</p>
    <dl class="flex flex-wrap items-baseline gap-x-5 gap-y-1" aria-hidden="true">
      {#each pairs as pair (pair.label)}
        <div class="flex items-baseline gap-1.5" title={pair.hint}>
          <dt class="text-muted-foreground">{pair.label}</dt>
          <dd class="font-medium tabular-nums">{pair.value}</dd>
        </div>
      {/each}
    </dl>
    <Button variant="outline" size="sm" aria-haspopup="dialog" aria-expanded={open} onclick={() => requestOpen(true)}>{canManage ? "Edit policy" : "Show policy"}</Button>
  {/if}
</div>

<Sheet.Root bind:open={() => open, requestOpen}>
  <Sheet.Content side="right" class="w-full sm:max-w-xl">
    <Sheet.Header>
      <Sheet.Title>{label} distribution policy</Sheet.Title>
      <Sheet.Description>Which account new sessions use and when running sessions move to another one.</Sheet.Description>
    </Sheet.Header>
    {#if draft}
    <form id={`${prefix}-form`} class="mt-4 grid gap-5" onsubmit={submit}>
      <fieldset class="grid gap-4" disabled={!canManage || save.isPending}>
        <!-- Each choice is a card with its consequence on it: the difference between the options is the explanation. -->
        <div class="grid gap-2">
          <span id={`${prefix}-mode-label`} class="text-body-sm font-medium">Mode</span>
          <div role="radiogroup" aria-labelledby={`${prefix}-mode-label`} class="grid gap-2">
            {#each MODE_OPTIONS as option (option.value)}
              <ChoiceCard title={option.label} description={option.explanation} checked={draft.mode === option.value} onSelect={() => edit({ mode: option.value })} />
            {/each}
          </div>
        </div>

        {#if draft.mode === "auto"}
          <div class="grid gap-2">
            <span id={`${prefix}-strategy-label`} class="text-body-sm font-medium">Strategy</span>
            <div role="radiogroup" aria-labelledby={`${prefix}-strategy-label`} class="grid gap-2">
              {#each STRATEGY_OPTIONS as option (option.value)}
                <ChoiceCard title={option.label} description={option.explanation} checked={draft.strategy === option.value} onSelect={() => edit({ strategy: option.value })} />
              {/each}
            </div>
          </div>

          {#if !usesCeilings(draft.strategy)}
            <div class="grid gap-1.5">
              <span class="text-body-sm font-medium">Band</span>
              <SegmentedControl
                label="Band"
                value={draft.spread}
                options={(["eng", "normal", "locker"] as PolicySpread[]).map((value) => ({ value, label: { eng: "Tight", normal: "Normal", locker: "Loose" }[value], hint: `${SPREAD_POINTS[value]} percentage points` }))}
                onChange={(spread) => edit({ spread })}
              />
              <p class="text-body-sm text-muted-foreground">Tight {SPREAD_POINTS.eng}, normal {SPREAD_POINTS.normal}, loose {SPREAD_POINTS.locker} percentage points of usage. Tighter bands even out accounts sooner but switch more often.</p>
            </div>
          {:else}
            <!-- One track, two thumbs: "Prefer below" (soft ceiling) can never pass "Use up to" (hard ceiling), D-19. -->
            <div role="group" aria-labelledby={`${prefix}-limits-label`} aria-describedby={`${prefix}-limits-hint`} class="grid gap-2">
              <div class="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
                <span id={`${prefix}-limits-label`} class="text-body-sm font-medium">Limits per account</span>
                <span class="flex gap-4 text-body-sm" data-testid="policy-limits">
                  <span><span class="text-muted-foreground">Prefer below</span> <span class="font-medium tabular-nums">{draft.soft_ceiling}%</span></span>
                  <span><span class="text-muted-foreground">Use up to</span> <span class="font-medium tabular-nums">{draft.hard_ceiling}%</span></span>
                </span>
              </div>
              <RangeSlider
                value={[draft.soft_ceiling, draft.hard_ceiling]}
                min={50}
                max={100}
                labels={["Prefer below", "Use up to"]}
                format={(value) => `${value}%`}
                scale={[50, 60, 70, 80, 90, 100]}
                disabled={!canManage || save.isPending}
                onValueChange={(pair) => edit(ceilingsFrom(pair))}
              />
              <p id={`${prefix}-limits-hint`} class="text-body-sm text-muted-foreground">
                New work prefers accounts below the first value. Only when every account is past it does work continue, up to the second value. Arrow keys move a value by one percent. Fleet-wide quota warnings and refusals follow the limit under <a class="text-primary underline underline-offset-2" href={`${resolve("limits")}#quotas`}>Usage limits</a>.
              </p>
              {#if issues.soft_ceiling || issues.hard_ceiling}
                <p class="text-body-sm text-destructive" role="alert">{issues.soft_ceiling ?? issues.hard_ceiling}</p>
              {/if}
            </div>
            {#if draft.strategy === "reset_aware" && draft.use_up_before_reset_hours !== undefined}
              <FormField id={`${prefix}-use-up`} label="Use up to the limit in the last N hours before a weekly reset" hint={`An account whose weekly reset is this close is used before accounts that reset later, up to ${draft.hard_ceiling - 5} % while another account has room and up to ${draft.hard_ceiling} % when none has, so its quota does not expire unused. 0 to 72; 0 turns it off.`} error={issues.use_up_before_reset_hours}>
                {#snippet children(f)}
                  <Input id={`${prefix}-use-up`} class="sm:max-w-48" type="number" min={0} max={72} step={1} required value={draft!.use_up_before_reset_hours} oninput={(e) => edit({ use_up_before_reset_hours: e.currentTarget.valueAsNumber })} aria-describedby={f.describedBy} aria-invalid={f.invalid} />
                {/snippet}
              </FormField>
            {/if}
          {/if}

          <FormField id={`${prefix}-dwell`} label="Minimum dwell (minutes)" hint="After a switch the scope stays put at least this long, 0 to 240. Each switch rebuilds the prompt cache." error={issues.min_dwell_minutes}>
            {#snippet children(f)}
              <Input id={`${prefix}-dwell`} class="sm:max-w-48" type="number" min={0} max={240} step={1} required value={draft!.min_dwell_minutes} oninput={(e) => edit({ min_dwell_minutes: e.currentTarget.valueAsNumber })} aria-describedby={f.describedBy} aria-invalid={f.invalid} />
            {/snippet}
          </FormField>
        {/if}

        {#if draft.reserve_release_hours !== undefined}
          <!-- Both modes: the quota reserve also bounds launches under the manual policy. -->
          <FormField id={`${prefix}-reserve-release`} label="Release the quota reserve over the last N hours before a weekly reset" hint="An account's quota reserve, the share kept for your own use such as the provider's web chat, shrinks step by step over these hours before its weekly reset, down to the floor below, so what you have not used goes to the fleet instead of expiring. 0 to 72; 0 keeps the whole reserve until the reset." error={issues.reserve_release_hours}>
            {#snippet children(f)}
              <Input id={`${prefix}-reserve-release`} class="sm:max-w-48" type="number" min={0} max={72} step={1} required value={draft!.reserve_release_hours} oninput={(e) => edit({ reserve_release_hours: e.currentTarget.valueAsNumber })} aria-describedby={f.describedBy} aria-invalid={f.invalid} />
            {/snippet}
          </FormField>
        {/if}

        {#if draft.reserve_floor_percent !== undefined}
          <FormField id={`${prefix}-reserve-floor`} label="Reserve floor (points)" hint="The part of an account's quota reserve that is never released before the weekly reset, so the provider's web chat keeps working to the end of the week. A reserve at or below the floor is not released at all. 0 to 20; 0 releases the whole reserve." error={issues.reserve_floor_percent}>
            {#snippet children(f)}
              <Input id={`${prefix}-reserve-floor`} class="sm:max-w-48" type="number" min={0} max={20} step={1} required value={draft!.reserve_floor_percent} oninput={(e) => edit({ reserve_floor_percent: e.currentTarget.valueAsNumber })} aria-describedby={f.describedBy} aria-invalid={f.invalid} />
            {/snippet}
          </FormField>
        {/if}

        {#if pausable}
          <!-- Its own choice, in both modes: an operator's own switch request is paused for as well. -->
          <div class="grid gap-3 border-t pt-4">
            <div class="flex items-start justify-between gap-4">
              <div class="grid gap-1">
                <span id={`${prefix}-pause-label`} class="text-body-sm font-medium">Pause sessions for a switch</span>
                <p id={`${prefix}-pause-hint`} class="text-body-sm text-muted-foreground">
                  A switch needs a moment when no session of that user on that host talks to the model, which can take hours. When on, the server asks the sessions to wait at their next step, switches, and lets them continue. Sessions started before this existed cannot be paused.
                </p>
              </div>
              <Switch
                checked={draft.pause === "on"}
                onCheckedChange={(on) => edit({ pause: on ? "on" : "off" })}
                disabled={!canManage || save.isPending}
                aria-labelledby={`${prefix}-pause-label`}
                aria-describedby={`${prefix}-pause-hint`}
              />
            </div>
            {#if draft.pause === "on"}
              <div class="grid gap-4 sm:grid-cols-2">
                <FormField id={`${prefix}-pause-after`} label="Wait for a natural gap first (seconds)" hint="How long a pending switch of a wrapper before cxx 0.9.222 waits for a gap between turns before sessions are paused, 0 to 3600. An account at its limit is not waited for." error={issues.pause_after_seconds}>
                  {#snippet children(f)}
                    <Input id={`${prefix}-pause-after`} class="sm:max-w-48" type="number" min={0} max={3600} step={1} required value={draft!.pause_after_seconds} oninput={(e) => edit({ pause_after_seconds: e.currentTarget.valueAsNumber })} aria-describedby={f.describedBy} aria-invalid={f.invalid} />
                  {/snippet}
                </FormField>
                <FormField id={`${prefix}-pause-hold`} label="Hold a session at most (seconds)" hint="The longest any session waits, 30 to 300. If not every session has paused by then, all continue and the switch is tried again later." error={issues.pause_hold_seconds}>
                  {#snippet children(f)}
                    <Input id={`${prefix}-pause-hold`} class="sm:max-w-48" type="number" min={30} max={300} step={1} required value={draft!.pause_hold_seconds} oninput={(e) => edit({ pause_hold_seconds: e.currentTarget.valueAsNumber })} aria-describedby={f.describedBy} aria-invalid={f.invalid} />
                  {/snippet}
                </FormField>
              </div>
            {/if}
          </div>
        {/if}

        {#if autoDrainable}
          <div class="flex items-start justify-between gap-4 border-t pt-4">
            <div class="grid gap-1">
              <span id={`${prefix}-auto-drain-label`} class="text-body-sm font-medium">Auto-drain before reset</span>
              <p id={`${prefix}-auto-drain-hint`} class="text-body-sm text-muted-foreground">
                Drains an account to 100 % in the 24 h before its weekly reset; Claude only.{draft.mode === "manual" ? " It needs the automatic mode." : ""}
              </p>
            </div>
            <Switch
              checked={draft.auto_drain === true}
              onCheckedChange={(on) => edit({ auto_drain: on })}
              disabled={!canManage || save.isPending || draft.mode === "manual"}
              aria-labelledby={`${prefix}-auto-drain-label`}
              aria-describedby={`${prefix}-auto-drain-hint`}
            />
          </div>
        {/if}
      </fieldset>

      {#if !always && liveDraft !== null}
        <div class="grid gap-1 border-t pt-4">
          <div class="flex items-start justify-between gap-4">
            <div class="grid gap-1">
              <span id={`${prefix}-live-label`} class="text-body-sm font-medium">Live switching</span>
              <p id={`${prefix}-live-hint`} class="text-body-sm text-muted-foreground">
                When on, running {label} sessions whose wrapper can switch (cxx 0.9.222 or newer: Codex with its receiver attached, Grok, Kimi) move to another account by the policy; a move that needs a backend restart happens only when the account cannot carry on or somebody asks. Off, or an older wrapper: the account changes at the next launch. On by default, not yet verified with two real accounts here.
              </p>
            </div>
            <Switch
              checked={liveDraft === true}
              onCheckedChange={(on) => { liveDraft = on; saved = false; save.reset(); }}
              disabled={!canManage || save.isPending}
              aria-labelledby={`${prefix}-live-label`}
              aria-describedby={`${prefix}-live-hint`}
            />
          </div>
        </div>
      {/if}

      <p class="text-body-sm text-muted-foreground">
        {#if always}
          Running {label} sessions switch live, without a restart: with cxx 0.9.222 at once, also mid-turn; older wrappers at the next gap between turns{draft.pause === "on" ? ", or while the sessions are paused for it" : ""}.
        {:else if live}
          Running {label} sessions whose wrapper can switch move to another account while they run; all others change account at their next launch.
        {:else}
          Live switching of running {label} sessions is off. The policy decides which account a new launch picks.
        {/if}
      </p>

      {#if canManage}
        <div class="flex flex-wrap items-center gap-3">
          <Button type="submit" size="sm" disabled={save.isPending || !dirty || hasIssues}>Save policy</Button>
          <Button type="button" variant="outline" size="sm" onclick={() => requestOpen(false)}>{dirty ? "Cancel" : "Close"}</Button>
          <SaveState pending={save.isPending} error={save.error} {dirty} {saved} />
        </div>
      {/if}
    </form>
    {/if}
  </Sheet.Content>
</Sheet.Root>

<ConfirmDialog
  bind:open={confirmDiscard}
  title="Discard policy changes?"
  description={`Your changes to the ${label} distribution policy are not saved.`}
  confirmLabel="Discard changes"
  cancelLabel="Keep editing"
  destructive
  onConfirm={discard}
/>
