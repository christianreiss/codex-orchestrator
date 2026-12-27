<script lang="ts" module>
  import { api } from "#lib/api/client.ts";
  import { ENGINE_META, type Engine } from "#lib/constants/engines.ts";

  export interface EmulationSettings {
    enabled: boolean;
    window_hours: 5 | 8;
    action: "suggest_pause" | "suggest_ignore" | "hard_stop";
    auto_resume: boolean;
  }
  export interface QuotaPolicy {
    unlimited: boolean;
    short_warn_percent: number | null;
    long_warn_percent: number | null;
    short_auto_resume: boolean;
    long_auto_resume: boolean;
  }
  type Value = { defaults: QuotaPolicy; override: QuotaPolicy | null; effective: QuotaPolicy; emulation?: EmulationSettings };
  const pathOf = (engine: Engine, accountId?: number) => (accountId ? `/admin/accounts/${accountId}/quota-policy` : `/admin/quota-policy/${engine}`);
  /** An engine's rules, or one account's. */
  export const quotaPolicyRead = (engine: Engine, accountId?: number) => ({ queryKey: ["settings", "quota-policy", engine, accountId ?? "default"], queryFn: () => api.get<Value>(pathOf(engine, accountId)) });
</script>

<script lang="ts">
  /**
   * When agents are warned before a quota window is full, and whether interrupted work goes on after its
   * reset: an engine's rules as one row of Usage limits, or with `accountId` one account's own form.
   */
  import { untrack } from "svelte";
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import Info from "@lucide/svelte/icons/info";
  import { DraftGuard, EditorForm, SegmentedControl, SettingsRow, StateBlock } from "#lib/components/page/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { InfoTip } from "#lib/components/ui/tooltip/index.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { emulatedShare, emulationWords, resumeWords, warningWords } from "./quota-policy-words.ts";

  let { engine, accountId, dirty: unsaved = $bindable(false) }: { engine: Engine; accountId?: number; dirty?: boolean } = $props();
  const WINDOWS = [
    { title: "Short window", note: "where the provider has one", warn: "short_warn_percent", resume: "short_auto_resume" },
    { title: "Long window", note: "weekly or monthly", warn: "long_warn_percent", resume: "long_auto_resume" },
  ] as const;
  const ACTIONS = [
    { value: "suggest_pause", label: "Warn and advise a pause" },
    { value: "suggest_ignore", label: "Warn and advise to go on" },
    { value: "hard_stop", label: "Stop new work" },
  ] as const;

  const uid = $props.id();
  const qc = useQueryClient();
  const label = $derived(ENGINE_META[engine].label);
  const canManage = $derived($authStore.can(accountId ? "auth.manage" : "settings.manage"));
  const query = createQuery(() => quotaPolicyRead(engine, accountId));
  const stored = $derived(query.data?.effective ? query.data : null);

  let draft = $state<QuotaPolicy | null>(null);
  let inherit = $state(false);
  let emulation = $state<EmulationSettings>({ enabled: false, window_hours: 5, action: "suggest_pause", auto_resume: false });
  let baseline = $state("");
  const sign = (p: QuotaPolicy, inherited: boolean, e: EmulationSettings) => JSON.stringify([
    inherited, p.unlimited, p.short_warn_percent, p.long_warn_percent, p.short_auto_resume, p.long_auto_resume,
    ...(accountId ? [] : [e.enabled, e.window_hours, e.action, e.auto_resume]),
  ]);
  const signValue = (value: Value) => sign(value.effective, !!accountId && !value.override, value.emulation ?? emulation);
  const dirty = $derived(draft !== null && sign(draft, inherit, emulation) !== baseline);
  $effect(() => { unsaved = dirty; });
  const conflict = $derived(dirty && stored !== null && signValue(stored) !== baseline);
  const wrong = (percent: number | null) => percent !== null && !(Number.isInteger(percent) && percent >= 1 && percent <= 100);
  const valid = $derived(draft !== null && !wrong(draft.short_warn_percent) && !wrong(draft.long_warn_percent));
  function adopt(value: Value) {
    draft = { ...value.effective };
    inherit = !!accountId && !value.override;
    if (value.emulation) emulation = { ...value.emulation };
    baseline = signValue(value);
  }
  $effect(() => { const value = stored; if (value) untrack(() => { if (!dirty) adopt(value); }); });

  const save = createMutation(() => ({
    mutationFn: () => api.put<Value>(pathOf(engine, accountId), { policy: inherit ? null : draft, ...(accountId ? {} : { emulation }) }),
    onSuccess: async (value: Value) => {
      adopt(value);
      qc.setQueryData(quotaPolicyRead(engine, accountId).queryKey, value);
      await qc.invalidateQueries({ queryKey: ["accounts"] });
    },
  }));
  const locked = $derived(!canManage || save.isPending);
  /** An account that follows the engine, or has no limit, shows its rules without offering them. */
  const settled = $derived(!!accountId && (inherit || !!draft?.unlimited));
</script>

{#snippet toggle(text: string, checked: boolean, change: (on: boolean) => void, off = locked)}
  <label class="flex min-h-9 w-fit items-center gap-2.5 text-body"><Switch {checked} disabled={off} onCheckedChange={change} aria-label={text} />{text}</label>
{/snippet}

{#snippet form(policy: QuotaPolicy)}
  <EditorForm label="{label} quota policy" saveLabel={accountId ? "Save quota policy" : "Save"} savedLabel={accountId ? "Quota policy saved" : undefined}
    onSave={() => save.mutate()} onReset={() => { if (stored) adopt(stored); save.reset(); }} {dirty} {valid} {conflict} disabled={!canManage} pending={save.isPending} saved={save.isSuccess} error={save.error}>
    {#if accountId}
      <div>
        {@render toggle("Use engine defaults", inherit, (on) => { inherit = on; if (on && stored) draft = { ...stored.defaults }; })}
        {@render toggle("PayG / unlimited", policy.unlimited, (on) => { policy.unlimited = on; }, locked || inherit)}
        <p class="text-body-sm text-muted-foreground">Unlimited: no warnings, no refused starts and no resuming for this account.</p>
      </div>
    {/if}
    <div class="grid gap-x-8 gap-y-4 sm:grid-cols-2">
      {#each WINDOWS as window (window.title)}
        {@const percent = policy[window.warn]}
        <div role="group" aria-labelledby="{uid}-{window.warn}">
          <p id="{uid}-{window.warn}" class="text-body font-medium">{window.title} <span class="text-body-sm font-normal text-muted-foreground">{window.note}</span></p>
          <div class="flex flex-wrap items-center gap-x-2">
            {@render toggle("Warn agents", percent !== null, (on) => { policy[window.warn] = on ? 85 : null; }, locked || settled)}
            {#if percent !== null}
              <span class="flex items-center gap-2 text-body text-muted-foreground">at <Input class="h-8 w-16" type="number" min={1} max={100} step={1} value={Number.isNaN(percent) ? "" : percent} disabled={locked || settled}
                oninput={(event) => { policy[window.warn] = event.currentTarget.valueAsNumber; }} aria-label="Warning threshold (%)" aria-invalid={wrong(percent) || undefined} aria-describedby={wrong(percent) ? `${uid}-${window.warn}-error` : undefined} /> %</span>
            {/if}
          </div>
          {#if wrong(percent)}<p id="{uid}-{window.warn}-error" class="text-body-sm text-destructive">Enter a whole number from 1 to 100.</p>{/if}
          {@render toggle("Resume interrupted work", policy[window.resume], (on) => { policy[window.resume] = on; }, locked || settled)}
        </div>
      {/each}
    </div>
    <p class="text-body-sm text-muted-foreground">Work goes on in its own session. Starting by itself needs a persistent host.</p>
    {#if !accountId}
      <div role="group" aria-label="Emulated short quota" class="space-y-3 border-t pt-3">
        <div class="flex items-center gap-1">
          {@render toggle("Emulate a short quota", emulation.enabled, (on) => { emulation.enabled = on; })}
          <InfoTip label="About the emulated quota" class="min-h-7 min-w-7 justify-center text-muted-foreground hover:text-foreground"><Info class="h-3.5 w-3.5" aria-hidden="true" />{#snippet content()}<div class="space-y-1.5 text-body-sm"><p>For accounts whose provider has no short window: each window may use an equal part of the week, from its first use on.</p><p>Every host on the account shares it. Without a current weekly reading it only warns; PayG accounts are left out.</p></div>{/snippet}</InfoTip>
        </div>
        {#if emulation.enabled}
          <div class="grid gap-x-8 gap-y-4 sm:grid-cols-2">
            <div class="space-y-1.5">
              <p class="text-body font-medium leading-none">Window</p>
              <SegmentedControl label="Window duration" value={String(emulation.window_hours)} options={[{ value: "5", label: "5 hours" }, { value: "8", label: "8 hours" }]} disabled={locked} onChange={(hours) => { emulation.window_hours = hours === "8" ? 8 : 5; }} />
              <p class="text-body-sm text-muted-foreground">{emulatedShare(emulation.window_hours)}% of the weekly allowance each.</p>
            </div>
            <FormField id="{uid}-action" label="When it is used up" hint={emulation.action === "hard_stop" ? "The current turn can finish. VIP hosts stop too." : "Warns at the short window's threshold."}>
              {#snippet children(f)}<SimpleSelect id="{uid}-action" class="w-60" value={emulation.action} options={ACTIONS} disabled={locked} onValueChange={(action) => { emulation.action = action as EmulationSettings["action"]; }} aria-describedby={f.describedBy} />{/snippet}
            </FormField>
          </div>
          {#if emulation.action === "hard_stop"}
            <div>
              {@render toggle("Resume held work after the reset", emulation.auto_resume, (on) => { emulation.auto_resume = on; })}
              <p class="text-body-sm text-muted-foreground">In its own session. Otherwise it waits until you retry or cancel it.</p>
            </div>
          {/if}
        {/if}
      </div>
    {/if}
  </EditorForm>
{/snippet}

<DraftGuard {dirty} preserveOnSamePath />
{#if !accountId}
  {@const emulated = emulationWords(stored?.emulation)}
  <SettingsRow
    id="quota-policy-{engine}" {engine} {label} description={stored ? resumeWords(stored.effective) : undefined} {dirty} disabled={!draft}
    value={stored ? warningWords(stored.effective) : query.isPending ? "Loading…" : "Not available"}
    error={query.isError ? `${stored ? "Could not refresh" : "Could not load"} the ${label} rules: ${query.error.message}` : null} onRetry={() => void query.refetch()} retryLabel="Retry {label}"
  >
    {#snippet note()}{#if emulated}<p class="text-body-sm text-muted-foreground">{emulated}</p>{/if}{/snippet}
    {#if draft}{@render form(draft)}{/if}
  </SettingsRow>
{:else if query.isError && !stored}
  <StateBlock state="error" cause={query.error} message="Could not load quota policy: {query.error.message}" onRetry={() => query.refetch()} />
{:else if draft}
  {@render form(draft)}
{:else}
  <StateBlock state="loading" rows={3} message="Loading quota policy" />
{/if}
