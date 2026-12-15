<script lang="ts">
  import { untrack } from "svelte";
  import { createQuery, createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { api } from "#lib/api/client.ts";
  import { expectServerRetention } from "#lib/api/answer-shape.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import DraftGuard from "#lib/components/page/DraftGuard.svelte";
  import StateBlock from "#lib/components/page/StateBlock.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { ARMING_FAMILIES, eligibleCount, shortenedFamilies, type RetentionFamily } from "./shortening.ts";
  type Policy = { audit_days: number; history_hours: number; quota_days: number; plan_days?: number | null; armed: boolean };
  type Run = { id?: string; status?: string; started_at?: string; completed_at?: string; counts?: Record<string, number>; families?: Record<string, { at: string; changed: number }> };
  type Status = { policy: Policy; revision: string; observed_at: string; run: Run | null; limits: Record<string, [number, number]>; fixed: { receipt_result_days: number; receipt_record_days: number; internal_receipt_days: number; transfer_days: number; git_days: number; docker_max_files: number; docker_file_mb: number; docker_age_limit: boolean }; obligations: { family: string; due: boolean; due_at: string | null }[] };
  type Preview = { revision: string; observed_at: string; families: Record<string, { eligible: number; retained: number }>; history: { sessions: number; messages: number; note: string } };
  const qc = useQueryClient(), key = ["settings", "server-retention"];
  const query = createQuery<Status>(() => ({ queryKey: key, queryFn: () => api.get<unknown>("/admin/server-retention").then(expectServerRetention<Status>) }));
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
  // Deleting now is its own action and needs automatic cleanup on (D-5); turning it on is separate.
  const start = createMutation(() => ({ mutationFn: async () => {
    if (!query.data || !preview.data || preview.data.revision !== query.data.revision) throw new Error("The policy changed. Refresh the preview before deleting history.");
    runRequest ??= crypto.randomUUID();
    return api.post<Run>("/admin/server-retention/run", { client_request_id:runRequest, expected_revision:query.data.revision });
  }, onSuccess: () => { confirmOpen=false; runRequest=null; preview.reset(); }, onSettled: () => { void qc.invalidateQueries({ queryKey:key }); } }));
  /** Turns automatic cleanup on or off; the saved periods stay. */
  const arm = createMutation(() => ({ mutationFn: (armed: boolean) => {
    if (!query.data) throw new Error("The retention policy is not loaded.");
    return api.post<unknown>("/admin/server-retention", { policy:{...query.data.policy,armed}, expected_revision:query.data.revision }).then(expectServerRetention<Status>);
  }, onSuccess: data => { qc.setQueryData(key,data); adopt(data); preview.reset(); armOpen=false; }, onSettled: () => { void qc.invalidateQueries({ queryKey:key }); } }));
  // The counts behind a question: a candidate preview never authorizes a run, so it has its own mutation.
  const candidate = createMutation(() => ({ mutationFn: (policy: Policy) => api.post<Preview>("/admin/server-retention/preview", { policy }) }));
  let shortenAsk = $state<{ families: RetentionFamily[]; preview: Preview } | null>(null), shortenOpen = $state(false);
  let armAsk = $state<Preview | null>(null), armOpen = $state(false);
  let askError = $state<string | null>(null);
  const counted: Record<RetentionFamily, string> = { auditlogs:"audit records", adminaudit:"admin events", quota:"quota readings", receipts:"command receipts", portal:"ended portal sessions", conversations:"inactive conversations" };
  const tally = (families: readonly RetentionFamily[], preview: Preview) => families.filter(f => (preview.families?.[f]?.eligible ?? 0) > 0).map(f => `${preview.families[f]!.eligible.toLocaleString()} ${counted[f]}`).join(", ");
  async function submitPolicy() {
    if (!canManage || !valid || conflict || !query.data) return;
    const families = shortenedFamilies(query.data.policy, draft);
    if (!families.length) return void save.mutate(draft);
    askError = null;
    try { shortenAsk = { families, preview: await candidate.mutateAsync(draft) }; save.reset(); shortenOpen = true; }
    catch (err) { askError = `Could not count what the shorter periods delete, so nothing was saved: ${(err instanceof Error && err.message) || "the server returned no reason"}`; }
  }
  async function askArm() {
    if (!query.data) return;
    askError = null;
    try { armAsk = await candidate.mutateAsync({ ...query.data.policy, armed: true }); arm.reset(); armOpen = true; }
    catch (err) { askError = `Could not count what automatic cleanup deletes first, so it stays off: ${(err instanceof Error && err.message) || "the server returned no reason"}`; }
  }
  const shortenCount = $derived(shortenAsk ? eligibleCount(shortenAsk.families, shortenAsk.preview.families) : 0);
  const armCount = $derived(armAsk ? eligibleCount(ARMING_FAMILIES, armAsk.families) : 0);
  const names: Record<string,string> = { auditlogs:"Audit records", adminaudit:"Admin events", quota:"Quota history", receipts:"Command receipts", portal:"Ended portal sessions", conversations:"Inactive conversations" };
  const count = (run: Run) => Object.values(run.counts ?? {}).reduce((sum,n) => sum+n,0);
  function confirmRun() { confirmOpen=true; }
</script>

<DraftGuard {dirty} preserveOnSamePath />
<section class="space-y-4 py-4" aria-labelledby="server-retention-title">
  <div>
    <h3 id="server-retention-title" class="text-h2">Server history</h3>
    <p class="text-body-sm text-muted-foreground">Keep useful history in the orchestrator database. Active native sessions, paused jobs and unresolved outcomes stay protected. Cleanup waits until records become eligible.</p>
  </div>
  {#if query.isPending}
    <StateBlock state="loading" rows={3} message="Loading server retention" />
  {:else if query.error}
    <StateBlock state="error" cause={query.error} message={`Could not load server retention: ${query.error.message}`} onRetry={() => void query.refetch()} />
  {:else if query.data}
    <div class="flex flex-wrap items-center gap-3">
      <p class="text-body-sm">Automatic audit, quota and receipt cleanup: <strong>{query.data.policy.armed ? "On" : "Off"}</strong>. Server communication history uses the protected lifecycle cleanup either way.</p>
      {#if query.data.policy.armed}
        <Button variant="outline" size="sm" disabled={!canManage || dirty || arm.isPending} onclick={() => arm.mutate(false)}>{arm.isPending ? "Turning off…" : "Turn off automatic cleanup"}</Button>
      {:else}
        <Button variant="outline" size="sm" disabled={!canManage || dirty || arm.isPending || candidate.isPending} onclick={() => void askArm()}>Turn on automatic cleanup…</Button>
      {/if}
    </div>
    {#if arm.error && !armOpen}<p role="alert" class="text-body-sm text-destructive">{arm.error.message}</p>{/if}
    <form class="space-y-4" onsubmit={event => { event.preventDefault(); void submitPolicy(); }}>
      <div class="grid gap-4 sm:grid-cols-3">
        <label class="grid gap-1 text-body-sm" for="retention-audit">Audit history (days)
          <Input id="retention-audit" type="number" min="1" max="3650" step="1" bind:value={audit} disabled={!canManage || save.isPending} aria-describedby="retention-audit-help" required />
          <span id="retention-audit-help" class="text-caption text-muted-foreground">Authentication, admin and security audit.</span>
        </label>
        <label class="grid gap-1 text-body-sm" for="retention-history">Inactive history (hours)
          <Input id="retention-history" type="number" min="1" max="87600" step="1" bind:value={hours} disabled={!canManage || save.isPending} aria-describedby="retention-history-help" required />
          <span id="retention-history-help" class="text-caption text-muted-foreground">Ended sessions and unreferenced communication history.</span>
        </label>
        <label class="grid gap-1 text-body-sm" for="retention-quota">Quota history (days)
          <Input id="retention-quota" type="number" min="1" max="3650" step="1" bind:value={quota} disabled={!canManage || save.isPending} aria-describedby="retention-quota-help" required />
          <span id="retention-quota-help" class="text-caption text-muted-foreground">Current readings and calculation baselines remain protected.</span>
        </label>
      </div>
      <div class="space-y-2">
        <label class="flex items-center gap-2 text-body-sm"><Switch checked={plansOn} onCheckedChange={(value) => plansOn = value} disabled={!canManage || save.isPending} aria-label="Delete finished plans automatically" />Delete finished plans automatically</label>
        <p id="retention-plans-help" class="text-caption text-muted-foreground">Off by default: finished plans, with their journal, revisions and order, are kept. When on, a completed or canceled plan is deleted whole once it is older than the days below. Active plans are never deleted. No backup is made.</p>
        {#if plansOn}
          <label class="grid max-w-xs gap-1 text-body-sm" for="retention-plans">Finished plans (days after completion)
            <Input id="retention-plans" type="number" min="1" max="3650" step="1" bind:value={planDays} disabled={!canManage || save.isPending} aria-describedby="retention-plans-help" required />
          </label>
        {/if}
      </div>
      {#if !valid}<p role="alert" class="text-body-sm text-destructive">Enter whole days from 1 to 3650 and hours from 1 to 87600.</p>{/if}
      {#if conflict}<p role="alert" class="text-body-sm text-destructive">The effective policy changed while you were editing. Your draft is preserved.</p><Button type="button" variant="outline" onclick={() => { if (query.data) adopt(query.data); }}>Discard draft and reload</Button>{/if}
      {#if save.error}<p role="alert" class="text-body-sm text-destructive">{save.error.message}</p>{/if}
      {#if askError}<p role="alert" class="text-body-sm text-destructive">{askError}</p>{/if}
      <div class="flex flex-wrap items-center gap-3">
        <Button type="submit" disabled={!canManage || !dirty || !valid || conflict || save.isPending || candidate.isPending}>{save.isPending ? "Saving…" : candidate.isPending ? "Counting…" : "Save changes"}</Button>
        <span role="status" class="text-body-sm text-muted-foreground">{dirty ? "Unsaved changes" : "Effective policy loaded"}</span>
      </div>
    </form>
    <div class="space-y-2 border-y py-3 text-body-sm">
      <p>Command results: {query.data.fixed.receipt_result_days} days. Their request IDs and checksums: {query.data.fixed.receipt_record_days} days, to prevent duplicate execution. Unreferenced internal receipts: {query.data.fixed.internal_receipt_days} days.</p>
      <p>Always deleted after their last use: ended transfers {query.data.fixed.transfer_days} days, unused Git worktrees, clones and merge requests {query.data.fixed.git_days} days.</p>
      <p>API and MySQL diagnostic logs: up to {query.data.fixed.docker_max_files} × {query.data.fixed.docker_file_mb} MB per container. Rotation limits size; it does not guarantee deletion after a number of days.</p>
      <p class="text-muted-foreground">Local transcripts, host overrides, library versions and account credentials use their separate existing rules.</p>
    </div>
    <div class="space-y-3">
      <h4 class="text-body font-semibold">Delete eligible history now</h4>
      <p class="text-body-sm text-muted-foreground">{query.data.policy.armed ? "Preview the saved rules, then delete what is eligible without waiting for the next automatic pass. Cleanup creates no database or storage backup." : "Turn on automatic cleanup first; deleting now uses the same rules."}</p>
      <Button variant="outline" disabled={dirty || preview.isPending || query.data.run?.status === "running"} onclick={() => preview.mutate()}>{preview.isPending ? "Checking…" : "Preview eligible history"}</Button>
      {#if dirty}<p class="text-caption text-muted-foreground">Save changes before previewing.</p>{/if}
      {#if preview.error}<p role="alert" class="text-body-sm text-destructive">{preview.error.message}</p>{/if}
      {#if preview.data}
        <div class="overflow-x-auto" role="region" aria-label="Retention preview">
          <table class="w-full text-left text-body-sm"><caption class="sr-only">Eligibility under the saved server retention policy</caption><thead><tr><th class="py-2">History</th><th class="px-3 py-2 text-right">Eligible</th><th class="py-2 text-right">Retained</th></tr></thead>
            <tbody>{#each Object.entries(preview.data.families) as [family,summary]}<tr class="border-t"><th scope="row" class="py-2 font-normal">{names[family] ?? family}</th><td class="px-3 py-2 text-right tabular-nums">{summary.eligible.toLocaleString()}</td><td class="py-2 text-right tabular-nums">{summary.retained.toLocaleString()}</td></tr>{/each}</tbody>
          </table>
        </div>
        <p class="text-caption text-muted-foreground">{preview.data.history.note} Observed <time datetime={preview.data.observed_at}>{new Date(preview.data.observed_at).toLocaleString(undefined, { timeZoneName:"short" })}</time>.</p>
        {#if query.data.policy.armed}<Button variant="destructive" disabled={!canManage || dirty || preview.data.revision !== query.data.revision || start.isPending} onclick={confirmRun}>Delete eligible history now</Button>{/if}
      {/if}
      {#if start.error}<p role="alert" class="text-body-sm text-destructive">{start.error.message} Refresh the status before retrying.</p>{/if}
      {#if query.data.run?.id}
        {@const run=query.data.run}
        <p role="status" class="text-body-sm">Cleanup {run.status}: {count(run).toLocaleString()} primary records deleted or compacted.{#if run.completed_at} Completed <time datetime={run.completed_at}>{new Date(run.completed_at).toLocaleString(undefined, { timeZoneName:"short" })}</time>.{/if}</p>
        {#if run.status === "running"}<p class="text-caption text-muted-foreground">Runs in small batches. Protected work can remain older than the cutoff.</p>{/if}
      {/if}
    </div>
  {/if}
</section>
<Dialog.Root bind:open={confirmOpen}>
  <Dialog.Content>
    <Dialog.Header><Dialog.Title>Delete eligible server history</Dialog.Title><Dialog.Description>Apply the saved retention policy to this orchestrator database now. Eligible history is permanently removed. No database or storage backup is created. Active work and necessary state stay protected.</Dialog.Description></Dialog.Header>
    {#if start.error}<p role="alert" class="text-body-sm text-destructive">{start.error.message}</p>{/if}
    <Dialog.Footer><Button variant="outline" disabled={start.isPending} onclick={() => { confirmOpen=false; }}>Cancel</Button><Button variant="destructive" disabled={start.isPending || !canManage} onclick={() => start.mutate()}>{start.isPending ? "Starting…" : "Delete eligible server history"}</Button></Dialog.Footer>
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
  error={save.isError ? save.error.message : null}
  onConfirm={async () => { await save.mutateAsync(draft); shortenOpen = false; }}
/>

<ConfirmDialog
  bind:open={armOpen}
  title="Turn on automatic cleanup?"
  description={armCount === 0
    ? "Nothing is old enough to go now. From now on audit records, admin events, quota history and command receipts go once they are older than the saved periods."
    : `It starts right away and deletes ${armCount.toLocaleString()} ${armCount === 1 ? "record" : "records"}: ${armAsk ? tally(ARMING_FAMILIES, armAsk) : ""}. After that it runs by itself. No backup is made; active work stays protected. Turning it off again is one click.`}
  confirmLabel="Turn on automatic cleanup"
  busyLabel="Turning on…"
  destructive={armCount > 0}
  busy={arm.isPending}
  error={arm.isError ? arm.error.message : null}
  onConfirm={() => arm.mutate(true)}
/>
