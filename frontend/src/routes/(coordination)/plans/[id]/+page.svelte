<script lang="ts">
  /**
   * One plan, in fact order (VRD-1): verdict, what needs you, then activity.
   * Needs you shows only an operator duty (C1): asked decisions and a lost
   * coordinator. Everything else is neutral text with no count. The plan comes
   * from one query under the `plan` root, which `plan.changed` refreshes, so step
   * state moves live and no section steals focus.
   */
  import { page } from "$app/state";
  import { resolve } from "$app/paths";
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import Ellipsis from "@lucide/svelte/icons/ellipsis";
  import { PageShell, Section, StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import CopyButton from "#lib/components/ui/copy-button/copy-button.svelte";
  import { WarningIcon } from "#lib/verdict/tone-icons.ts";
  import { plansApi, planKeys, type PlanDetail } from "#lib/api/plans.ts";
  import { hostsListQueryOptions } from "#lib/api/hosts.ts";
  import { agentMessagingAddressesQuery } from "#lib/api/agentMessaging.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { setPageLabel } from "#lib/stores/page-label.ts";
  import { UrlFilters } from "#lib/utils/url-filters.svelte.ts";
  import { consolePrincipal, newRequestId } from "#lib/components/board/board-model.ts";
  import PlanVerdict from "#lib/components/plans/PlanVerdict.svelte";
  import PlanSteps from "#lib/components/plans/PlanSteps.svelte";
  import PlanDecisions from "#lib/components/plans/PlanDecisions.svelte";
  import PlanLedger from "#lib/components/plans/PlanLedger.svelte";
  import PlanJournal from "#lib/components/plans/PlanJournal.svelte";
  import AssignCoordinatorSheet from "#lib/components/plans/AssignCoordinatorSheet.svelte";
  import { planRead, planVerdict } from "#lib/components/plans/plans-verdict.ts";
  import { decisionSections, shortSha, takeoverDueAt } from "#lib/components/plans/plan-model.ts";
  import { planWrite } from "#lib/components/plans/plans-actions.ts";

  const id = $derived(page.params.id ?? "");
  const auth = $derived($authStore);
  const canRead = $derived(auth.can("plans.read"));
  const qc = useQueryClient();
  const filterState = new UrlFilters({ ledger: "" });
  const detail = createQuery<PlanDetail>(() => ({ queryKey: planKeys.detail(id), queryFn: ({ signal }) => plansApi.get(id, signal), enabled: canRead && !!id }));
  const hosts = createQuery(() => ({ ...hostsListQueryOptions(), enabled: auth.can("hosts.read") }));
  const addresses = agentMessagingAddressesQuery(() => auth.can("agent_messaging.read"));

  const plan = $derived(detail.data);
  $effect(() => { if (plan?.plan.title) return setPageLabel(page.url.pathname, plan.plan.title); });
  const me = $derived(consolePrincipal(auth.user));
  const hostName = (hostId: number | null) => (hostId === null ? null : (hosts.data?.hosts.find((host) => host.id === hostId)?.fqdn ?? null));
  const agentName = (addressId: string) => {
    const address = addresses.data?.addresses.find((entry) => entry.id === addressId);
    return address ? `${address.name || address.alias || address.username}${address.fqdn ? ` · ${address.fqdn}` : ""}` : null;
  };
  const verdict = $derived(detail.isError ? planVerdict({ status: "error" }) : plan ? planVerdict(planRead(plan)) : planVerdict({ status: "pending" }));
  const sections = $derived(plan ? decisionSections(plan.decisions) : null);
  const lost = $derived(!!plan?.list.coordinator_lost);
  const asked = $derived(sections?.asked.length ?? 0);
  const project = $derived(plan?.base.project?.slug ?? null);
  const live = $derived(plan?.plan.state !== "completed");

  // A detached coordinator becomes "lost" five minutes later without an event: look once then.
  $effect(() => {
    const due = plan ? takeoverDueAt({ state: plan.plan.state, coordinator: plan.coordinator }) : null;
    const at = due ? Date.parse(due) : NaN;
    if (!Number.isFinite(at) || at <= Date.now()) return;
    const timer = setTimeout(() => void detail.refetch(), at - Date.now() + 1000);
    return () => clearTimeout(timer);
  });

  let assignOpen = $state(false);
  let expandedOrder = $state(false);

  // Cancel, force close and archive: each one confirmation naming the plan.
  type Close = "cancel" | "force" | "archive";
  let closing = $state<Close | null>(null);
  let closeOpen = $state(false);
  let reason = $state("");
  let closeId = $state<string | null>(null);
  let closeBusy = $state(false);
  let closeError = $state<string | null>(null);
  function startClose(kind: Close) { closing = kind; reason = ""; closeId = null; closeError = null; closeOpen = true; }
  async function confirmClose() {
    if (!plan || !closing) return;
    closeId ??= newRequestId();
    closeBusy = true;
    closeError = null;
    const kind = closing;
    const request_id = closeId;
    const result = await planWrite(() =>
      kind === "cancel" ? plansApi.cancel(id, { request_id, reason: reason.trim() })
      : kind === "force" ? plansApi.forceClose(id, { request_id, reason: reason.trim(), confirm_slug: plan!.plan.slug })
      : plansApi.archive(id, { request_id }),
    );
    closeBusy = false;
    if (result.ok) {
      closeOpen = false;
      closeId = null;
      await Promise.all([qc.invalidateQueries({ queryKey: ["plan"] }), qc.invalidateQueries({ queryKey: ["plans"] })]);
    } else closeError = result.uncertain ? `${result.message} Try again: the same request is sent, so it cannot apply twice.` : result.message;
  }
  const closeCopy = $derived(
    closing === "cancel" ? { title: "Cancel plan", confirm: "Cancel plan", description: "No new work starts. The plan closes once its ledger is cleared, or you force close it." }
    : closing === "force" ? { title: "Force close plan", confirm: "Force close plan", description: "The plan closes now. Anything its ledger still lists stays on the machines and is recorded as left behind." }
    : { title: "Archive plan", confirm: "Archive plan", description: "Hides the completed plan from the default list. Nothing is deleted." },
  );
  const canClose = $derived(closing === "archive" || !!reason.trim());
</script>

<PageShell title={plan?.plan.title ?? "Plan"} {verdict} width="wide">
  {#snippet actions()}
    <Button variant="outline" href={resolve("plans")}>All plans</Button>
    {#if plan && auth.can("plans.manage") && (live || (plan.plan.state === "completed" && !plan.plan.archived_at))}
      <DropdownMenu.Root>
        <DropdownMenu.Trigger class="inline-flex h-9 w-9 items-center justify-center rounded border outline-hidden hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring" aria-label="More actions for this plan"><Ellipsis class="h-4 w-4" aria-hidden="true" /></DropdownMenu.Trigger>
        <DropdownMenu.Content align="end">
          {#if live && plan.plan.state !== "closing"}<DropdownMenu.Item onSelect={() => startClose("cancel")}>Cancel plan…</DropdownMenu.Item>{/if}
          {#if live}<DropdownMenu.Item onSelect={() => startClose("force")}>Force close…</DropdownMenu.Item>{/if}
          {#if !live && !plan.plan.archived_at}<DropdownMenu.Item onSelect={() => startClose("archive")}>Archive plan…</DropdownMenu.Item>{/if}
        </DropdownMenu.Content>
      </DropdownMenu.Root>
    {/if}
  {/snippet}

  {#if !canRead}
    <StateBlock state="denied" message="Plans are not available to this account" capability="plans.read" />
  {:else if detail.isPending}
    <StateBlock state="loading" message="Loading the plan" rows={6} />
  {:else if detail.isError && !plan}
    <StateBlock state="error" cause={detail.error} message={`Could not load the plan: ${detail.error.message}`} onRetry={() => void detail.refetch()} />
  {:else if plan}
    {#if detail.isError}<StateBlock state="stale" cause={detail.error} message="Could not refresh the plan" onRetry={() => void detail.refetch()} />{/if}

    {#if lost || asked}
      <section aria-labelledby="plan-needs" class="space-y-3" data-testid="plan-needs-you">
        <h2 id="plan-needs" class="flex items-center gap-1.5 text-h2 text-warning-muted-foreground"><WarningIcon class="h-4 w-4" aria-hidden="true" />Needs you{#if asked}{" · "}{asked}{/if}</h2>
        {#if lost}<PlanVerdict coordinator={plan.coordinator} canAssign={auth.can("plans.manage")} onAssign={() => (assignOpen = true)} />{/if}
        <PlanDecisions part="asked" planId={plan.plan.id} {project} decisions={plan.decisions} {me} canReview={auth.can("plans.review")} canAnswer={auth.can("projects.participate")} />
      </section>
    {/if}

    {#if plan.target}
      <Section title="Target" description={plan.target.statement}>
        {#if plan.target.criteria.length}
          <ul class="space-y-1 text-body-sm" aria-label="Criteria">
            {#each plan.target.criteria as criterion (criterion.id)}
              <li class="[overflow-wrap:anywhere]">
                <span class="font-mono">{criterion.id}</span> {criterion.text}
                <span class="text-muted-foreground">· {criterion.assessment ? (criterion.assessment.met ? "Met" : "Not met") : "Not assessed yet"}{#if criterion.assessment?.evidence}: {criterion.assessment.evidence}{/if}</span>
              </li>
            {/each}
          </ul>
        {/if}
      </Section>
    {/if}

    <Section title="Steps" id="steps">
      <PlanSteps planId={plan.plan.id} steps={plan.steps} complaints={plan.complaints} nameOf={agentName} planRevision={plan.plan.revision} canReview={auth.can("plans.review")} ready={detail.isSuccess} />
    </Section>

    {#if plan.decisions.some((decision) => decision.state !== "asked")}
      <Section title="Decisions" id="decisions">
        <div class="space-y-4"><PlanDecisions part="rest" planId={plan.plan.id} {project} decisions={plan.decisions} {me} canReview={auth.can("plans.review")} canAnswer={auth.can("projects.participate")} /></div>
      </Section>
    {/if}

    <Section title="Complaints" id="complaints">
      {#if !plan.complaints.length}
        <p class="text-body-sm text-muted-foreground">No complaints.</p>
      {:else}
        <ul class="space-y-1 text-body-sm" aria-label="Complaints">
          {#each [...plan.complaints].sort((a, b) => Number(b.state === "open") - Number(a.state === "open")) as complaint (complaint.id)}
            <li class="[overflow-wrap:anywhere]"><span class="font-mono">{complaint.complaint_key}</span> {complaint.state === "open" ? "Open" : complaint.state === "resolved" ? "Resolved" : "Rejected"}{complaint.step_key ? ` · step ${complaint.step_key}` : ""}: {complaint.text}{#if complaint.resolution} · {complaint.resolution}{/if}{#if complaint.follow_up_step_key} · follow-up {complaint.follow_up_step_key}{/if}</li>
          {/each}
        </ul>
      {/if}
    </Section>

    <Section title="Ledger" id="ledger" description="What the plan created, and whether it is cleaned up.">
      <PlanLedger ledger={plan.ledger} filter={filterState.values.ledger} onFilter={(value) => (filterState.values.ledger = value)} {hostName} />
    </Section>

    {#if plan.force_close}
      <Section title="Left behind" id="left-behind" description={`Force closed: ${plan.force_close.reason}`}>
        {#if plan.force_close.leftovers.length}
          <p class="text-body-sm text-muted-foreground">{plan.force_close.leftovers.length} ledger {plan.force_close.leftovers.length === 1 ? "entry was" : "entries were"} not cleared. They stay in the ledger above with their locators and hosts.</p>
        {:else}<p class="text-body-sm text-muted-foreground">Nothing was left behind.</p>{/if}
      </Section>
    {/if}

    {#if plan.report}
      <Section title="Report" id="report">
        <p class="text-body-sm [overflow-wrap:anywhere]">{plan.report.summary}</p>
        {#if plan.report.checks}<p class="mt-1 text-body-sm text-muted-foreground">{plan.report.checks.total} checks recorded{plan.report.checks.failed ? `, ${plan.report.checks.failed} not passing` : ""}.</p>{/if}
      </Section>
    {/if}

    <Section title="Base and start" id="base">
      <dl class="grid gap-x-6 gap-y-1 text-body-sm sm:grid-cols-[max-content_1fr]">
        <dt class="text-muted-foreground">Requested by</dt><dd>{plan.base.requester?.display ?? plan.base.requester?.id ?? "Unknown"}</dd>
        {#if plan.base.repo}<dt class="text-muted-foreground">Repository</dt><dd class="break-all font-mono">{plan.base.repo.origin}{plan.base.repo.target_branch ? ` · ${plan.base.repo.target_branch}` : ""}</dd>{/if}
        {#if plan.base.host_ids.length}<dt class="text-muted-foreground">Hosts</dt><dd>{plan.base.host_ids.map((hostId) => hostName(hostId) ?? `Host ${hostId}`).join(", ")}</dd>{/if}
        {#if plan.start?.sha}<dt class="text-muted-foreground">Start</dt><dd class="flex flex-wrap items-center gap-1"><span class="font-mono">{shortSha(plan.start.sha)}</span><CopyButton value={plan.start.sha} variant="ghost" size="icon" class="h-6 w-6" aria-label="Copy the start commit" />{#if plan.start.version}<span>· version {plan.start.version}</span>{/if}{#if plan.start.observed_at}<Timestamp value={plan.start.observed_at} class="text-muted-foreground" />{/if}</dd>{/if}
        {#if plan.start?.known_problems?.length}<dt class="text-muted-foreground">Known problems</dt><dd><ul class="list-disc pl-4">{#each plan.start.known_problems as problem (problem)}<li class="[overflow-wrap:anywhere]">{problem}</li>{/each}</ul></dd>{/if}
        <dt class="text-muted-foreground">Rules</dt>
        <dd>
          <ul class="list-disc pl-4">
            {#if plan.base.rules.push}<li>Push: {plan.base.rules.push.replace(/_/g, " ")}</li>{/if}
            {#if plan.base.rules.deploy}<li>Deploy: {plan.base.rules.deploy.replace(/_/g, " ")}</li>{/if}
            {#each plan.base.rules.approvals ?? [] as rule (rule)}<li class="[overflow-wrap:anywhere]">{rule}</li>{/each}
            {#each plan.base.rules.prohibitions ?? [] as rule (rule)}<li class="[overflow-wrap:anywhere]">{rule}</li>{/each}
          </ul>
        </dd>
      </dl>
      <div class="mt-2">
        {#if plan.base.order_redacted}
          <p class="text-body-sm text-muted-foreground">The verbatim order is hidden from this account.</p>
        {:else if plan.base.order}
          <Button variant="outline" size="sm" aria-expanded={expandedOrder} onclick={() => (expandedOrder = !expandedOrder)}>{expandedOrder ? "Hide the order" : "Show the whole order"}</Button>
          {#if expandedOrder}<pre class="mt-2 max-h-96 overflow-auto whitespace-pre-wrap rounded-md border bg-muted p-3 text-body-sm [overflow-wrap:anywhere]">{plan.base.order}</pre>{/if}
        {/if}
      </div>
    </Section>

    <Section title="Journal" id="journal" description={`Revision ${plan.plan.revision}`}>
      <PlanJournal planId={plan.plan.id} revision={plan.plan.journal_seq} />
    </Section>
  {/if}
</PageShell>

{#if plan}
  <AssignCoordinatorSheet bind:open={assignOpen} planId={plan.plan.id} currentAddressId={plan.coordinator?.address_id ?? null} />
  <ConfirmDialog
    bind:open={closeOpen}
    title={closeCopy.title}
    description={`${closeCopy.description} Plan: ${plan.plan.title}.`}
    confirmLabel={closeCopy.confirm}
    destructive={closing === "force"}
    requireText={closing === "force" ? plan.plan.slug : null}
    requireTextLabel="Type the plan's slug to confirm"
    busy={closeBusy}
    error={closeError}
    confirmDisabled={!canClose}
    size="md"
    onConfirm={confirmClose}
  >
    {#if closing !== "archive"}
      <FormField id="plan-close-reason" label="Reason" required>
        {#snippet children(control)}<Textarea id="plan-close-reason" bind:value={reason} rows={3} maxlength={2000} aria-describedby={control.describedBy} />{/snippet}
      </FormField>
    {/if}
  </ConfirmDialog>
{/if}
