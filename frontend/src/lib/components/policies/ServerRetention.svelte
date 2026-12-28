<script lang="ts" module>
  import { api } from "#lib/api/client.ts";
  import { expectServerRetention } from "#lib/api/answer-shape.ts";

  type Policy = { audit_days: number; history_hours: number; quota_days: number; plan_days?: number | null; armed: boolean };
  type Run = { id?: string; status?: string; started_at?: string; completed_at?: string; counts?: Record<string, number>; families?: Record<string, { at: string; changed: number }> };
  type Status = { policy: Policy; revision: string; observed_at: string; run: Run | null; limits: Record<string, [number, number]>; fixed: { receipt_result_days: number; receipt_record_days: number; internal_receipt_days: number; transfer_days: number; git_days: number; docker_max_files: number; docker_file_mb: number; docker_age_limit: boolean }; obligations: { family: string; due: boolean; due_at: string | null }[] };
  export const serverRetentionRead = { queryKey: ["settings", "server-retention"], queryFn: () => api.get<unknown>("/admin/server-retention").then(expectServerRetention<Status>) };
</script>

<script lang="ts">
  import { untrack } from "svelte";
  import { createQuery, createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { authStore } from "#lib/stores/auth.ts";
  import { DraftGuard, EditorForm, Fact, Facts, notSaved, rowReport, SettingsGroup, SettingsRow, StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { ARMING_FAMILIES, eligibleCount, shortenedFamilies, type RetentionFamily } from "./shortening.ts";
  import { PRODUCT_NAME } from "#lib/product.ts";
  type Preview = { revision: string; observed_at: string; families: Record<string, { eligible: number; retained: number }>; history: { sessions: number; messages: number; note: string } };
  const qc = useQueryClient(), key = serverRetentionRead.queryKey;
  const query = createQuery(() => serverRetentionRead);
  let audit = $state(14), hours = $state(24), quota = $state(7);
  // Finished plans (card #2, D15): off unless the operator turns it on; the day count only counts while on.
  let plansOn = $state(false), planDays = $state(365);
  let baseline = $state(""), baselineRevision = $state("");
  let confirmOpen = $state(false), runRequest = $state<string | null>(null);
  const canManage = $derived($authStore.can("settings.manage"));
  const signature = (p: Pick<Policy, "audit_days" | "history_hours" | "quota_days" | "plan_days">) => JSON.stringify([p.audit_days,p.history_hours,p.quota_days,p.plan_days ?? null]);
  const draft = $derived({ audit_days: audit, history_hours: hours, quota_days: quota, plan_days: plansOn ? planDays : null, armed: query.data?.policy.armed ?? false });
  const dirty = $derived(!!baseline && signature(draft) !== baseline);
  const conflict = $derived(dirty && !!query.data && query.data.revision !== baselineRevision);
  const valid = $derived(Object.entries({ audit_days:audit, history_hours:hours, quota_days:quota }).every(([name,value]) => Number.isInteger(value) && value >= (query.data?.limits[name]?.[0] ?? 1) && value <= (query.data?.limits[name]?.[1] ?? (name === "history_hours" ? 87600 : 3650))) && (!plansOn || (Number.isInteger(planDays) && planDays >= (query.data?.limits.plan_days?.[0] ?? 1) && planDays <= (query.data?.limits.plan_days?.[1] ?? 3650))));
  function adopt(data: Status) { audit=data.policy.audit_days; hours=data.policy.history_hours; quota=data.policy.quota_days; plansOn=data.policy.plan_days != null; if (data.policy.plan_days != null) planDays=data.policy.plan_days; baseline=signature(data.policy); baselineRevision=data.revision; }
  $effect(() => { const data=query.data; if (data) untrack(() => { if (!dirty) adopt(data); }); });
  const save = createMutation(() => ({ mutationFn: (policy: Policy) => api.post<unknown>("/admin/server-retention", { policy, expected_revision: baselineRevision }).then(expectServerRetention<Status>),
    onSuccess: data => { adopt(data); qc.setQueryData(key,data); preview.reset(); }, onSettled: () => { void qc.invalidateQueries({ queryKey:key }); } }));
  const preview = createMutation(() => ({ mutationFn: () => api.post<Preview>("/admin/server-retention/preview", {}) }));
  // Deleting now is its own action and needs Automatic deletion on (D-5); turning it on is separate.
  const start = createMutation(() => ({ mutationFn: async () => {
    if (!query.data || !preview.data || preview.data.revision !== query.data.revision) throw new Error("The policy changed. Refresh the preview before deleting history.");
    runRequest ??= crypto.randomUUID();
    return api.post<Run>("/admin/server-retention/run", { client_request_id:runRequest, expected_revision:query.data.revision });
  }, onSuccess: () => { confirmOpen=false; runRequest=null; preview.reset(); }, onSettled: () => { void qc.invalidateQueries({ queryKey:key }); } }));
  /** Turns Automatic deletion on or off; the saved periods stay. */
  const arm = createMutation(() => ({ mutationFn: (armed: boolean) => {
    if (!query.data) throw new Error("The retention policy is not loaded.");
    return api.post<unknown>("/admin/server-retention", { policy:{...query.data.policy,armed}, expected_revision:query.data.revision }).then(expectServerRetention<Status>);
  }, onSuccess: data => { qc.setQueryData(key,data); adopt(data); preview.reset(); armOpen=false; }, onSettled: () => { void qc.invalidateQueries({ queryKey:key }); } }));
  // The counts behind a question: a candidate preview never authorizes a run, so it has its own mutation.
  const candidate = createMutation(() => ({ mutationFn: (policy: Policy) => api.post<Preview>("/admin/server-retention/preview", { policy }) }));
  let shortenAsk = $state<{ families: RetentionFamily[]; preview: Preview } | null>(null), shortenOpen = $state(false);
  let armAsk = $state<Preview | null>(null), armOpen = $state(false);
  let askError = $state<string | null>(null), armAskError = $state<string | null>(null);
  /** Whose question the server counts for: that row alone shows the wait. */
  let counting = $state<"periods" | "arm" | null>(null);
  const counted: Record<RetentionFamily, string> = { auditlogs:"audit records", adminaudit:"admin events", quota:"usage readings", receipts:"command receipts", portal:"ended sessions", conversations:"inactive conversations" };
  const tally = (families: readonly RetentionFamily[], preview: Preview) => families.filter(f => (preview.families?.[f]?.eligible ?? 0) > 0).map(f => `${preview.families[f]!.eligible.toLocaleString()} ${counted[f]}`).join(", ");
  async function submitPolicy() {
    if (!canManage || !valid || conflict || !query.data) return;
    const families = shortenedFamilies(query.data.policy, draft);
    if (!families.length) return void save.mutate(draft);
    askError = null; counting = "periods";
    try { shortenAsk = { families, preview: await candidate.mutateAsync(draft) }; save.reset(); shortenOpen = true; }
    catch (err) { askError = `Could not count what the shorter periods delete, so nothing was saved: ${(err instanceof Error && err.message) || "the server returned no reason"}`; }
    finally { counting = null; }
  }
  async function askArm() {
    if (!query.data) return;
    armAskError = null; counting = "arm";
    try { armAsk = await candidate.mutateAsync({ ...query.data.policy, armed: true }); arm.reset(); armOpen = true; }
    catch (err) { armAskError = `Could not count what this deletes first, so it stays off: ${(err instanceof Error && err.message) || "the server returned no reason"}`; }
    finally { counting = null; }
  }
  const shortenCount = $derived(shortenAsk ? eligibleCount(shortenAsk.families, shortenAsk.preview.families) : 0);
  const armCount = $derived(armAsk ? eligibleCount(ARMING_FAMILIES, armAsk.families) : 0);
  const names: Record<string,string> = { auditlogs:"Audit records", adminaudit:"Admin events", quota:"Usage history", receipts:"Command receipts", portal:"Ended sessions", conversations:"Inactive conversations" };
  const count = (run: Run) => Object.values(run.counts ?? {}).reduce((sum,n) => sum+n,0);
  const days = (n: number) => `${n} ${n === 1 ? "day" : "days"}`;
  const kept = $derived.by(() => {
    const p = query.data?.policy;
    return p ? `Audit ${days(p.audit_days)} · usage ${days(p.quota_days)} · ended sessions ${p.history_hours} ${p.history_hours === 1 ? "hour" : "hours"}` : "";
  });
  const armed = $derived(query.data?.policy.armed ?? false);
  // Opening "Delete old history now" shows at once what would go. A stored change discards that count, and
  // `isIdle` (never counted, or discarded) brings the next one while the row is open.
  let nowOpen = $state(false);
  $effect(() => { if (nowOpen && !dirty && query.data && preview.isIdle) untrack(() => preview.mutate()); });
</script>

<DraftGuard {dirty} preserveOnSamePath />
<SettingsGroup id="retention" title="Server history" description={`What ${PRODUCT_NAME} keeps in its database. Running work is never deleted.`}
  loading={query.isPending && "Loading server retention"} rows={4}
  failed={query.isError && !query.data && { message: `Could not load server retention: ${query.error.message}`, cause: query.error, onRetry: () => void query.refetch() }}
>
  {#if query.data}
    <SettingsRow
      id="retention-automatic" label="Automatic deletion" labelFor="retention-armed" descriptionId="retention-armed-help"
      description="Audit, usage and command records go once their time is up."
      {...(armAskError ? { error: armAskError, onRetry: () => void askArm() } : rowReport(arm, null, armOpen))}
    >
      {#snippet info()}<p>Ended sessions and finished conversations are cleaned up either way.</p><p>No backup is made of what is deleted.</p>{/snippet}
      {#snippet note()}{#if counting === "arm"}<p role="status" class="text-body-sm text-muted-foreground">Counting what would go first…</p>{/if}{/snippet}
      {#snippet control()}
        <Switch id="retention-armed" bind:checked={() => armed, () => {}} aria-describedby="retention-armed-help" disabled={!canManage || dirty || arm.isPending || candidate.isPending} onCheckedChange={(on) => { if (on) void askArm(); else arm.mutate(false); }} />
      {/snippet}
    </SettingsRow>
    <SettingsRow id="retention-periods" label="Retention periods" value={kept} {dirty}>
      <EditorForm
        label="Server history periods" onSave={() => void submitPolicy()} onReset={() => { if (query.data) adopt(query.data); save.reset(); askError = null; }}
        {dirty} {valid} {conflict} disabled={!canManage || candidate.isPending} pending={save.isPending} saved={save.isSuccess} error={shortenOpen ? null : save.error} saveLabel={counting === "periods" ? "Counting…" : "Save"}
      >
        <div class="grid gap-x-6 gap-y-4 sm:grid-cols-3">
          <FormField id="retention-audit" label="Audit history (days)" hint="Sign-ins and admin changes.">
            {#snippet children(f)}<Input id="retention-audit" class="w-28" type="number" min="1" max="3650" step="1" bind:value={audit} disabled={!canManage || save.isPending} aria-describedby={f.describedBy} required />{/snippet}
          </FormField>
          <FormField id="retention-quota" label="Usage history (days)" hint="Current readings always stay.">
            {#snippet children(f)}<Input id="retention-quota" class="w-28" type="number" min="1" max="3650" step="1" bind:value={quota} disabled={!canManage || save.isPending} aria-describedby={f.describedBy} required />{/snippet}
          </FormField>
          <FormField id="retention-history" label="Ended sessions (hours)" hint="With the messages only they used.">
            {#snippet children(f)}<Input id="retention-history" class="w-28" type="number" min="1" max="87600" step="1" bind:value={hours} disabled={!canManage || save.isPending} aria-describedby={f.describedBy} required />{/snippet}
          </FormField>
        </div>
        <div class="space-y-3">
          <label class="flex w-fit items-center gap-2.5 text-body"><Switch checked={plansOn} onCheckedChange={(value) => (plansOn = value)} disabled={!canManage || save.isPending} aria-describedby="retention-plans-help" />Delete finished plans automatically</label>
          {#if plansOn}
            <FormField id="retention-plans" label="Finished plans (days after completion)">
            {#snippet children(f)}<Input id="retention-plans" class="w-28" type="number" min="1" max="3650" step="1" bind:value={planDays} disabled={!canManage || save.isPending} aria-describedby="retention-plans-help" required />{/snippet}
          </FormField>
          {/if}
          <p id="retention-plans-help" class="text-body-sm text-muted-foreground">{plansOn ? "A finished plan goes whole, with its journal and revisions. Active plans stay." : "Finished plans are kept, with their journal and revisions."}</p>
        </div>
        {#if !valid}<p role="alert" class="text-body-sm text-destructive">Enter whole days from 1 to 3650 and hours from 1 to 87600.</p>{/if}
        {#if askError}<p role="alert" class="text-body-sm text-destructive">{askError}</p>{/if}
      </EditorForm>
    </SettingsRow>
    <SettingsRow id="retention-fixed" label="Fixed periods" description="What the server cleans up by itself, whatever is set above.">
      <Facts class="max-w-xl">
        <Fact label="Command results" value={days(query.data.fixed.receipt_result_days)} />
        <Fact label="Their request IDs" value="{days(query.data.fixed.receipt_record_days)}, so nothing runs twice" />
        <Fact label="Internal receipts" value={days(query.data.fixed.internal_receipt_days)} />
        <Fact label="Shared files" value="{days(query.data.fixed.transfer_days)} after they expired" />
        <Fact label="Git merges" value="{days(query.data.fixed.git_days)} without use" />
        <Fact label="Container logs" value="{query.data.fixed.docker_max_files} × {query.data.fixed.docker_file_mb} MB each, limited by size, not by age" />
      </Facts>
    </SettingsRow>
    <SettingsRow id="retention-now" label="Delete old history now" description={armed ? "Shows first what would go." : "Works once automatic deletion is on."} bind:open={nowOpen}>
      {#snippet note()}
        {#if query.data?.run?.id}
          {@const run = query.data.run}
          <p role="status" class="text-body-sm text-muted-foreground">{run.status === "running" ? "Deleting old history: " : "Last time: "}{count(run).toLocaleString()} {count(run) === 1 ? "record" : "records"}{run.status === "running" ? " so far" : ""}{#if run.completed_at}, <Timestamp value={run.completed_at} />{/if}</p>
        {/if}
      {/snippet}
      {#if dirty}<p class="text-body-sm text-muted-foreground">Save or undo the changed periods first.</p>
      {:else if preview.isPending}<StateBlock state="loading" rows={4} message="Counting old history" />
      {:else if preview.error}<StateBlock state="error" cause={preview.error} message="Could not count the old history" onRetry={() => preview.mutate()} />
      {:else if preview.data}
        <div class="max-w-xl overflow-x-auto" role="region" aria-label="Retention preview">
          <table class="w-full text-left text-body-sm">
            <caption class="sr-only">What the stored periods would delete now</caption>
            <thead class="text-muted-foreground"><tr><th class="py-1.5 font-medium">History</th><th class="px-3 py-1.5 text-right font-medium">Would go</th><th class="py-1.5 text-right font-medium">Stays</th></tr></thead>
            <tbody class="divide-y border-y">{#each Object.entries(preview.data.families) as [family, summary] (family)}<tr><th scope="row" class="py-1.5 font-normal">{names[family] ?? family}</th><td class="px-3 py-1.5 text-right tabular-nums">{summary.eligible.toLocaleString()}</td><td class="py-1.5 text-right tabular-nums text-muted-foreground">{summary.retained.toLocaleString()}</td></tr>{/each}</tbody>
          </table>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          {#if armed}<Button variant="destructive" size="sm" disabled={!canManage || preview.data.revision !== query.data.revision || start.isPending || query.data.run?.status === "running"} onclick={() => (confirmOpen = true)}>Delete old history…</Button>{/if}
          <Button variant="ghost" size="sm" onclick={() => preview.mutate()}>Count again</Button>
        </div>
      {/if}
      {#if start.error && !confirmOpen}<p role="alert" class="text-body-sm text-destructive">{start.error.message}</p>{/if}
    </SettingsRow>
  {/if}
</SettingsGroup>
<Dialog.Root bind:open={confirmOpen}>
  <Dialog.Content>
    <Dialog.Header><Dialog.Title>Delete old server history?</Dialog.Title><Dialog.Description>Everything listed as “would go” is removed for good. No backup is made. Running work stays.</Dialog.Description></Dialog.Header>
    {#if start.error}<p role="alert" class="text-body-sm text-destructive">{start.error.message}</p>{/if}
    <Dialog.Footer><Button variant="outline" disabled={start.isPending} onclick={() => { confirmOpen=false; }}>Cancel</Button><Button variant="destructive" disabled={start.isPending || !canManage} onclick={() => start.mutate()}>{start.isPending ? "Starting…" : "Delete old history"}</Button></Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>

<ConfirmDialog
  bind:open={shortenOpen}
  title="Shorten how long server history is kept?"
  description={shortenCount === 0
    ? "Nothing is old enough to go now. From now on records go once they are older than the new periods."
    : `The next cleanup pass starts right away and deletes ${shortenCount.toLocaleString()} ${shortenCount === 1 ? "record" : "records"}: ${shortenAsk ? tally(shortenAsk.families, shortenAsk.preview) : ""}. No backup is made; active work stays protected.`}
  confirmLabel={shortenCount === 0 ? "Save retention" : `Delete ${shortenCount.toLocaleString()} and save`}
  busyLabel="Saving…"
  destructive={shortenCount > 0}
  busy={save.isPending}
  error={save.isError ? notSaved(save.error) : null}
  onConfirm={async () => { await save.mutateAsync(draft); shortenOpen = false; }}
/>

<ConfirmDialog
  bind:open={armOpen}
  title="Turn on automatic deletion?"
  description={armCount === 0
    ? "Nothing is old enough to go now. From now on audit, usage and command records go once their time is up."
    : `It starts right away and deletes ${armCount.toLocaleString()} ${armCount === 1 ? "record" : "records"}: ${armAsk ? tally(ARMING_FAMILIES, armAsk) : ""}. After that it runs by itself. No backup is made; active work stays protected. Turning it off again is one click.`}
  confirmLabel="Turn on automatic deletion"
  busyLabel="Turning on…"
  destructive={armCount > 0}
  busy={arm.isPending}
  error={arm.isError ? notSaved(arm.error) : null}
  onConfirm={() => arm.mutate(true)}
/>
