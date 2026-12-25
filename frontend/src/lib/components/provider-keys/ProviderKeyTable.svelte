<script lang="ts">
  /**
   * One provider's keys. The row says only what decides traffic: name (with
   * the key in use), status, the monthly credit bar with its reset date, and
   * last use; the endpoint, verification reason, last error, order and credit
   * details sit in the row's detail (the Accounts row pattern). Keys with
   * credit left are tried first, soonest reset first; then keys without a
   * credit, sticky round robin from the key in use; used-up credits last. An API
   * that drains the monthly credit uses the first group only, and the summary
   * says how much is left, who answers now and when it renews. A
   * preferred key, chosen with "Use this key first", leads that order while its
   * credit is not used up, and the normal order applies again once it is. The
   * summary above the table names that order from the server's `key_order`.
   * Every row action is a separate labelled control (INT-1); without
   * `keys.manage` the table is read-only.
   */
  import { resolve } from "$app/paths";
  import ArrowDown from "@lucide/svelte/icons/arrow-down";
  import ArrowUp from "@lucide/svelte/icons/arrow-up";
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  import CircleDollarSign from "@lucide/svelte/icons/circle-dollar-sign";
  import KeySquare from "@lucide/svelte/icons/key-square";
  import Pause from "@lucide/svelte/icons/pause";
  import Pencil from "@lucide/svelte/icons/pencil";
  import Play from "@lucide/svelte/icons/play";
  import LocateFixed from "@lucide/svelte/icons/locate-fixed";
  import LocateOff from "@lucide/svelte/icons/locate-off";
  import Plus from "@lucide/svelte/icons/plus";
  import ShieldCheck from "@lucide/svelte/icons/shield-check";
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import * as Table from "#lib/components/ui/table/index.ts";
  import { Badge } from "#lib/components/ui/badge/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { DataTable, Section, Timestamp } from "#lib/components/page/index.ts";
  import RowActions from "#lib/components/data-table/RowActions.svelte";
  import { cn } from "#lib/utils/cn.ts";
  import type { ProviderKey, ProviderKeyProvider } from "#lib/api/types.ts";
  import CreditCell from "./CreditCell.svelte";
  import { apiOrder, displayOrder, drainsCredit, drainSummary, formatCents, hasCreditLeft, isUsable, ordinal, pinnedWhere, VERIFICATION } from "./provider-key-model";
  import { answerOf, answeredByLabel } from "#lib/components/api-keys/gateway-model.ts";

  type Props = {
    provider: ProviderKeyProvider;
    /** This provider's keys, in any order. */
    keys: readonly ProviderKey[];
    canManage: boolean;
    /** Ids whose verification is in flight. */
    verifying: ReadonlySet<number>;
    /** A reorder, pause or delete for this provider is in flight. */
    busy: boolean;
    /** The last failed action on this provider, shown beside the table (INT-5). */
    error?: string | null;
    onAdd: () => void;
    onEdit: (key: ProviderKey) => void;
    onVerify: (key: ProviderKey) => void;
    onToggle: (key: ProviderKey) => void;
    onDelete: (key: ProviderKey) => void;
    /** Move a key without a credit among the keys without a credit. */
    onMove: (key: ProviderKey, delta: -1 | 1) => void;
    /** Make this key the provider's preferred key. */
    onUse: (key: ProviderKey) => void;
    /** Clear the preferred key (this key): back to the normal order. */
    onStopPreferring: (key: ProviderKey) => void;
    onCorrectCredit: (key: ProviderKey) => void;
  };
  let { provider, keys, canManage, verifying, busy, error = null, onAdd, onEdit, onVerify, onToggle, onDelete, onMove, onUse, onStopPreferring, onCorrectCredit }: Props = $props();

  const rows = $derived(displayOrder(keys));
  const usable = $derived(keys.filter(isUsable).length);
  const upstream = $derived(provider.source === "upstream");
  const answer = $derived(answerOf(provider.source, provider.fallback));
  const api = $derived(provider.base_path ?? "its API");
  const draining = $derived(drainsCredit(provider));
  const order = $derived(apiOrder(keys, provider));
  const inUse = $derived(draining ? (order[0] ?? null) : (keys.find((k) => k.id === provider.current_key_id) ?? null));
  const preferred = $derived(keys.find((k) => k.id === provider.preferred_key_id) ?? null);
  const preferredLeads = $derived(preferred !== null && (provider.preferred_leads ?? false) && (!draining || hasCreditLeft(preferred)));
  const creditColumn = $derived(provider.credit_supported ?? false);
  const anyCredit = $derived(keys.some((k) => k.credit));
  /** Keys without a credit, in manual order: the ones Move up/down reorders. */
  const plain = $derived(rows.filter((k) => !k.credit));
  const columns = $derived(4 + (creditColumn ? 1 : 0) + (canManage ? 1 : 0));

  let expanded = $state<Set<number>>(new Set());
  function toggleDetail(id: number): void {
    const next = new Set(expanded);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    expanded = next;
  }

  const orderSummary = $derived.by(() => {
    if (order.length === 0) return "";
    const then = draining ? ", then to a subscription" : "";
    const names = order.slice(0, 4).map((k) => k.label);
    const more = order.length > 4 ? `, and ${order.length - 4} more` : "";
    return names.length === 1 ? `Requests go to ${names[0]}${then}.` : `Requests go to ${names[0]}, then ${names.slice(1).join(", then ")}${more}${then}.`;
  });
</script>

<Section id={`provider-${provider.provider}`} title={provider.label} description={`Spent by ${api} while a provider API key answers it, billed to your ${provider.label} account.`}>
  <div class="space-y-2">
    <p class="flex flex-wrap items-center gap-x-2 gap-y-1 text-body-sm text-muted-foreground">
      <span>{api} answered by:</span>
      <Badge variant={upstream ? "info" : "secondary"}>{answeredByLabel(provider.source, provider.fallback)}</Badge>
      <a class="text-primary underline-offset-2 hover:underline" href={resolve("api-keys?tab=routing#exposed-apis")}>Change under Routing</a>
    </p>
    {#if draining && usable > 0}<p class="text-body-sm" data-testid="drain-summary">{drainSummary(keys, provider)}</p>{/if}
    {#if keys.length > 0}
      <p class="text-body-sm text-muted-foreground">
        {usable} of {keys.length} {keys.length === 1 ? "key" : "keys"} usable. {orderSummary}
        {#if draining}
          Only keys with monthly credit left are used, the one that resets soonest first. Keys without a credit are not used by {api}.
        {:else if creditColumn}
          Keys with monthly credit left go first, the one that resets soonest first; then keys without a credit, staying on the key that last answered; a used-up credit is tried last.
        {:else if inUse}
          When the provider refuses a key (401, 403, 429) or cannot be reached, the next key takes over and stays in use.
        {/if}
      </p>
    {/if}
    {#if preferred}
      <p class="text-body-sm text-muted-foreground" data-testid="preferred-summary">
        {#if preferredLeads && preferred.credit}
          {preferred.label} is used first, ahead of this order, while its credit lasts. When it is used up, the order above applies by itself.
        {:else if preferredLeads}
          {preferred.label} is used first, ahead of this order. When the provider refuses it, the next key takes over until it works again.
        {:else}
          {preferred.label} is chosen to be used first, but {preferred.credit?.exhausted ? "its credit is used up" : draining && isUsable(preferred) ? "it has no monthly credit" : "it cannot be used now"}: the order above applies until it can be used again.
        {/if}
      </p>
    {/if}
    {#if creditColumn && anyCredit}
      <p class="text-body-sm text-muted-foreground">Credit left is this server's estimate from the usage of the answers it forwarded; correct it from a key's actions when the provider console shows otherwise.</p>
    {/if}
    {#if upstream && usable === 0}
      <p role="status" class="text-body-sm text-warning">
        {#if draining}
          {api} spends the monthly credit of its keys first, but no {provider.label} key is usable: a subscription answers its requests, spending subscription quota, until a key with credit is added or resumed.
        {:else if answer === "upstream-fallback"}
          {api} is answered by a provider API key, then the subscription, but no {provider.label} key is usable: a subscription answers its requests instead, spending subscription quota, until a key is added or resumed.
        {:else}
          {api} is answered by a provider API key, but no {provider.label} key is usable: its requests fail (503) until a key is added or resumed.
        {/if}
      </p>
    {/if}
    {#if error}<p role="alert" class="text-body-sm text-destructive">{error}</p>{/if}

    <DataTable
      reflow
      items={rows}
      key={(k) => k.id}
      caption={`${provider.label} keys`}
      emptyIcon={KeySquare}
      emptyTitle={`No ${provider.label} keys`}
      emptyDescription={`${api} needs a key before a provider API key can answer it.${creditColumn ? " A key can carry your plan's monthly API credit; keys with credit left are used first." : ""}`}
    >
      {#snippet emptyAction()}
        {#if canManage}<Button variant="outline" onclick={onAdd}><Plus class="h-4 w-4" />Add {provider.label} key</Button>{/if}
      {/snippet}
      {#snippet head()}
        <Table.Head>Name</Table.Head>
        <Table.Head>Status</Table.Head>
        {#if creditColumn}<Table.Head>Monthly credit</Table.Head>{/if}
        <Table.Head>Last used</Table.Head>
        {#if canManage}<Table.Head class="w-12"><span class="sr-only">Actions</span></Table.Head>{/if}
      {/snippet}
      {#snippet row(entry)}
        {@const verdict = VERIFICATION[entry.verification_state]}
        {@const checking = verifying.has(entry.id)}
        {@const open = expanded.has(entry.id)}
        {@const position = order.findIndex((k) => k.id === entry.id)}
        {@const plainIndex = plain.findIndex((k) => k.id === entry.id)}
        {@const detailId = `provider-key-detail-${entry.id}`}
        <Table.Row data-key-id={entry.id} class={cn(entry.id === inUse?.id && "bg-primary/[0.05] hover:bg-primary/[0.09] dark:bg-primary/[0.09] dark:hover:bg-primary/[0.13]")}>
          <Table.Cell class={cn("min-w-40", canManage && "max-sm:pr-12")}>
            <div class="flex items-start gap-1">
              <div class="min-w-0">
                <div class="font-medium [overflow-wrap:anywhere]">
                  {entry.label}
                  {#if entry.id === inUse?.id}<Badge class="ml-1 align-middle">In use</Badge>{/if}
                  {#if entry.id === provider.preferred_key_id}<Badge variant={preferredLeads ? "info" : "outline"} class="ml-1 align-middle" title={preferredLeads ? (entry.credit ? "Used first while its credit lasts." : "Used first.") : "Chosen to be used first; the normal order applies while it cannot be used."}>{preferredLeads ? "Preferred" : "Preferred, on hold"}</Badge>{/if}
                  {#if pinnedWhere(entry, provider.base_path)}<Badge variant="secondary" class="ml-1 align-middle" title={`Tried first for ${pinnedWhere(entry, provider.base_path)}, ahead of the failover order.`}>Pinned</Badge>{/if}
                </div>
                <code class="whitespace-nowrap font-mono text-caption text-muted-foreground">{entry.key_hint}</code>
              </div>
              <!-- After the name in the DOM, so the row's accessible name starts with the key; shown first. -->
              <button
                type="button"
                class="order-first -ml-1 mt-px inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                aria-expanded={open}
                aria-controls={open ? detailId : undefined}
                aria-label={`Details for ${entry.label}`}
                onclick={() => toggleDetail(entry.id)}
              >
                <ChevronRight class={cn("h-4 w-4 transition-transform", open && "rotate-90")} aria-hidden="true" />
              </button>
            </div>
          </Table.Cell>
          <Table.Cell class="min-w-32">
            <div class="flex flex-wrap items-center gap-1">
              <Badge variant={entry.state === "active" ? "secondary" : "outline"}>{entry.state === "active" ? "Active" : "Paused"}</Badge>
              {#if checking}
                <span role="status" class="text-caption text-muted-foreground">Checking…</span>
              {:else}
                <Badge variant={verdict.tone}>{verdict.label}</Badge>
              {/if}
            </div>
            {#if !checking && entry.state === "paused"}
              <div class="mt-0.5 text-caption text-muted-foreground">Not tried while paused</div>
            {:else if !checking && entry.verification_state === "invalid"}
              <div class="mt-0.5 text-caption text-muted-foreground">Skipped in failover</div>
            {:else if !checking && draining && !hasCreditLeft(entry)}
              <div class="mt-0.5 text-caption text-muted-foreground">{entry.credit ? "Not used until the credit renews" : `Not used by ${api}: no monthly credit`}</div>
            {/if}
          </Table.Cell>
          {#if creditColumn}
            <Table.Cell><CreditCell credit={entry.credit} keyName={entry.label} /></Table.Cell>
          {/if}
          <Table.Cell class="whitespace-nowrap text-body-sm">
            <span class="text-muted-foreground sm:hidden">Last used:&nbsp;</span><Timestamp value={entry.last_used_at} fallback="Never" />
          </Table.Cell>
          {#if canManage}
            <Table.Cell class="w-12 text-right max-sm:absolute max-sm:right-1 max-sm:top-1 max-sm:w-auto">
              <RowActions
                label={`Actions for ${entry.label}`}
                actions={[
                  ...(entry.id === provider.preferred_key_id
                    ? [{ label: "Stop using this key first", icon: LocateOff, disabled: busy, onClick: () => onStopPreferring(entry) }]
                    : isUsable(entry)
                      ? [{ label: "Use this key first", icon: LocateFixed, disabled: busy, onClick: () => onUse(entry) }]
                      : []),
                  ...(!entry.credit && plain.length > 1
                    ? [
                        { label: "Move up", icon: ArrowUp, disabled: busy || plainIndex <= 0, onClick: () => onMove(entry, -1) },
                        { label: "Move down", icon: ArrowDown, disabled: busy || plainIndex === plain.length - 1, onClick: () => onMove(entry, 1) },
                      ]
                    : []),
                  ...(entry.credit ? [{ label: "Correct credit left…", icon: CircleDollarSign, onClick: () => onCorrectCredit(entry) }] : []),
                  { label: "Verify key", icon: ShieldCheck, disabled: checking, onClick: () => onVerify(entry) },
                  entry.state === "active"
                    ? { label: "Pause key", icon: Pause, disabled: busy, onClick: () => onToggle(entry) }
                    : { label: "Resume key", icon: Play, disabled: busy, onClick: () => onToggle(entry) },
                  { label: "Edit key", icon: Pencil, onClick: () => onEdit(entry) },
                  { label: "Delete key", icon: Trash2, destructive: true, disabled: busy, onClick: () => onDelete(entry) },
                ]}
              />
            </Table.Cell>
          {/if}
        </Table.Row>
        {#if open}
          <Table.Row id={detailId} class="bg-muted/20 hover:bg-muted/20" data-testid="provider-key-detail">
            <Table.Cell colspan={columns} class="py-3">
              <dl class="grid gap-x-8 gap-y-2 whitespace-normal text-body-sm sm:pl-6 lg:grid-cols-2">
                <div>
                  <dt class="text-muted-foreground">Order</dt>
                  <dd>
                    {#if position >= 0}Tried {ordinal(position + 1)} by the next request.{:else if entry.state === "paused"}Not tried while paused.{:else if isUsable(entry)}Not used by {api}, which spends monthly credit only. A gateway key with its own choice can still use it.{:else}Not tried: the provider rejected it.{/if}
                    {#if entry.credit}Keys with a credit go by reset date.{:else if plain.length > 1}Position {plainIndex + 1} of {plain.length} keys without a credit.{/if}
                  </dd>
                </div>
                <div>
                  <dt class="text-muted-foreground">Endpoint</dt>
                  <dd><code class="font-mono text-caption [overflow-wrap:anywhere]">{entry.effective_base_url ?? provider.default_base_url}</code> <span class="text-muted-foreground">({entry.base_url ? "custom base URL" : "provider default"})</span></dd>
                </div>
                <div>
                  <dt class="text-muted-foreground">Verification</dt>
                  <dd>
                    {verdict.label}{#if entry.verification_reason}: {entry.verification_reason}{/if}.
                    {#if entry.verification_checked_at}Checked <Timestamp value={entry.verification_checked_at} />.{:else}Not checked yet.{/if}
                  </dd>
                </div>
                <div>
                  <dt class="text-muted-foreground">Last error</dt>
                  <dd>
                    {#if entry.last_error_at}
                      {entry.last_error_reason ?? (entry.last_error_status ? `HTTP ${entry.last_error_status}` : "Unknown error")}, <Timestamp value={entry.last_error_at} />.
                    {:else}None.{/if}
                  </dd>
                </div>
                {#if entry.credit}
                  {@const credit = entry.credit}
                  <div>
                    <dt class="text-muted-foreground">Credit cycle</dt>
                    <dd>{formatCents(credit.amount_cents)} a month, renewing on day {credit.reset_day} at 00:00 UTC. This cycle: <Timestamp value={credit.period_start} absolute /> to <Timestamp value={credit.next_reset_at} absolute />.</dd>
                  </div>
                  <div>
                    <dt class="text-muted-foreground">Spent (estimate)</dt>
                    <dd>
                      {formatCents(credit.spent_cents)} of {formatCents(credit.amount_cents)}, from the usage of the answers this server forwarded.
                      {#if credit.unmetered_requests > 0}{credit.unmetered_requests} {credit.unmetered_requests === 1 ? "answer" : "answers"} without readable usage, so at least this.{/if}
                      {#if credit.unpriced_model}{credit.unpriced_model} is not in the price table and was priced at the provider's most expensive rate.{/if}
                      {#if credit.provider_refused_at}The provider refused a request for a used-up credit <Timestamp value={credit.provider_refused_at} />.{/if}
                      {#if credit.adjusted_at}Last corrected or changed <Timestamp value={credit.adjusted_at} />.{/if}
                    </dd>
                  </div>
                {/if}
              </dl>
            </Table.Cell>
          </Table.Row>
        {/if}
      {/snippet}
    </DataTable>
  </div>
</Section>
