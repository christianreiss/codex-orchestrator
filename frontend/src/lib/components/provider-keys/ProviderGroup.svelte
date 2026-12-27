<script lang="ts">
  /**
   * One provider: which API its keys answer, and the keys in the order they are listed for requests. A row
   * says only what sets it apart from a key that simply works, and opens the key.
   */
  import { resolve } from "$app/paths";
  import ArrowDown from "@lucide/svelte/icons/arrow-down";
  import ArrowUp from "@lucide/svelte/icons/arrow-up";
  import CircleDollarSign from "@lucide/svelte/icons/circle-dollar-sign";
  import Info from "@lucide/svelte/icons/info";
  import LocateFixed from "@lucide/svelte/icons/locate-fixed";
  import LocateOff from "@lucide/svelte/icons/locate-off";
  import Pause from "@lucide/svelte/icons/pause";
  import Play from "@lucide/svelte/icons/play";
  import Plus from "@lucide/svelte/icons/plus";
  import ShieldCheck from "@lucide/svelte/icons/shield-check";
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import RowActions from "#lib/components/data-table/RowActions.svelte";
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import { IconAction, Panel, StatusDot, Timestamp } from "#lib/components/page/index.ts";
  import { InfoTip } from "#lib/components/ui/tooltip/index.ts";
  import type { ProviderKey, ProviderKeyProvider } from "#lib/api/types.ts";
  import { cn } from "#lib/utils/cn.ts";
  import CreditCell from "./CreditCell.svelte";
  import { apiOrder, displayOrder, drainsCredit, drainSummary, hasCreditLeft, isUsable, pinnedWhere, VERIFICATION } from "./provider-key-model";

  type Props = {
    provider: ProviderKeyProvider;
    /** This provider's keys, in any order. */
    keys: readonly ProviderKey[];
    canManage: boolean;
    /** Ids whose check is running. */
    checking: ReadonlySet<number>;
    /** A reorder, pause or delete for this provider is running. */
    busy: boolean;
    /** The last failed action on this provider (INT-5). */
    error?: string | null;
    onAdd: () => void;
    onOpen: (key: ProviderKey) => void;
    onCheck: (key: ProviderKey) => void;
    onToggle: (key: ProviderKey) => void;
    onDelete: (key: ProviderKey) => void;
    /** Move a key without a credit among the keys without one. */
    onMove: (key: ProviderKey, delta: -1 | 1) => void;
    /** Make this key go first, or (null) return to the usual order. */
    onPrefer: (key: ProviderKey | null) => void;
    onCorrectCredit: (key: ProviderKey) => void;
  };
  let { provider, keys, canManage, checking, busy, error = null, onAdd, onOpen, onCheck, onToggle, onDelete, onMove, onPrefer, onCorrectCredit }: Props = $props();

  const rows = $derived(displayOrder(keys));
  const upstream = $derived(provider.source === "upstream");
  const draining = $derived(drainsCredit(provider));
  const order = $derived(apiOrder(keys, provider));
  const api = $derived(provider.base_path ?? "its API");
  const usable = $derived(keys.some(isUsable));
  const inUse = $derived(draining ? (order[0]?.id ?? null) : (provider.current_key_id ?? null));
  const preferred = $derived(keys.find((key) => key.id === provider.preferred_key_id) ?? null);
  const preferredLeads = $derived(preferred !== null && (provider.preferred_leads ?? false) && (!draining || hasCreditLeft(preferred)));
  const drain = $derived(draining ? drainSummary(keys, provider) : null);
  /** What the lines under the heading leave out, behind its info mark. */
  const finer = $derived(upstream && !usable ? [] : [
    drain ? drain.detail : !upstream ? "Only app keys with their own choice use these keys." : provider.fallback ? "A subscription takes over when no key can answer." : "",
    preferred && preferredLeads ? `If ${provider.label} refuses ${preferred.label}, the next key takes over.` : "",
  ].filter(Boolean));
  const anyCredit = $derived(keys.some((key) => key.credit));
  /** Keys without a credit, in manual order: the ones Move up and down reorder. */
  const plain = $derived(rows.filter((key) => !key.credit));

  /** What sets the key apart; a key that works says nothing. */
  function words(key: ProviderKey): string[] {
    if (checking.has(key.id)) return ["Checking…"];
    return [...(key.state === "paused" ? ["Paused"] : []), ...(key.verification_state === "valid" ? [] : [VERIFICATION[key.verification_state].label])];
  }
  const actions = (key: ProviderKey) => {
    const index = plain.indexOf(key);
    return [
      ...(key.id === provider.preferred_key_id ? [{ label: "Stop using this key first", icon: LocateOff, disabled: busy, onClick: () => onPrefer(null) }]
        : isUsable(key) && keys.length > 1 ? [{ label: "Use this key first", icon: LocateFixed, disabled: busy, onClick: () => onPrefer(key) }] : []),
      ...(!key.credit && plain.length > 1 ? [
        { label: "Move up", icon: ArrowUp, disabled: busy || index <= 0, onClick: () => onMove(key, -1) },
        { label: "Move down", icon: ArrowDown, disabled: busy || index === plain.length - 1, onClick: () => onMove(key, 1) },
      ] : []),
      ...(key.credit ? [{ label: "Correct credit left…", icon: CircleDollarSign, onClick: () => onCorrectCredit(key) }] : []),
      { label: "Check key", icon: ShieldCheck, disabled: checking.has(key.id), onClick: () => onCheck(key) },
      key.state === "active" ? { label: "Pause key", icon: Pause, disabled: busy, onClick: () => onToggle(key) } : { label: "Resume key", icon: Play, disabled: busy, onClick: () => onToggle(key) },
      { label: "Delete key", icon: Trash2, destructive: true, disabled: busy, onClick: () => onDelete(key) },
    ];
  };
</script>

{#snippet address()}<a class="link" href={resolve("api-keys?tab=routing#exposed-apis")}>{api}</a>{/snippet}

<section id={`provider-${provider.provider}`} aria-label={`${provider.label} keys`} class="min-w-0 scroll-mt-20">
  <div class="mb-2 flex items-start justify-between gap-4">
    <div class="min-w-0 space-y-0.5 text-body-sm text-muted-foreground">
      <div class="flex items-center gap-1 text-foreground">
        <h2 class="flex items-center gap-2 text-h2"><EngineMark engine={provider.engine} />{provider.label}</h2>
        {#if finer.length}<InfoTip label={`About ${provider.label} keys`} class="-my-1 min-h-7 min-w-7 shrink-0 justify-center text-muted-foreground hover:text-foreground pointer-coarse:-mx-2 pointer-coarse:-my-3"><Info class="h-3.5 w-3.5" aria-hidden="true" />{#snippet content()}<div class="space-y-1.5 text-body-sm">{#each finer as line (line)}<p>{line}</p>{/each}</div>{/snippet}</InfoTip>{/if}
      </div>
      {#if upstream && !usable}<p role="status" class="text-warning">No key here can be used: {provider.fallback ? `a subscription answers ${api} and uses up its limit.` : `requests to ${api} fail (503).`}</p>
      {:else if drain}<p data-testid="drain-summary">{drain.text}</p>
      {:else if upstream}<p>Answers {@render address()}, billed to your {provider.label} account.</p>
      {:else}<p>A subscription answers {@render address()}.</p>{/if}
      {#if preferred}
        <p data-testid="preferred-summary">
          {#if preferredLeads}{preferred.label} goes first{preferred.credit ? " while its credit lasts" : ""}.
          {:else}{preferred.label} is on hold: {preferred.credit?.exhausted ? "its credit is used up" : draining && isUsable(preferred) ? "it has no monthly credit" : "it cannot be used now"}. The usual order applies.{/if}
        </p>
      {/if}
      {#if error}<p role="alert" class="text-destructive">{error}</p>{/if}
    </div>
    {#if canManage}<IconAction label={`Add ${provider.label} key`} onclick={onAdd} class="-my-1.5 shrink-0"><Plus aria-hidden="true" /></IconAction>{/if}
  </div>

  <Panel as="ul">
    {#each rows as key (key.id)}
      {@const marks = words(key)}
      <li class={cn("relative grid min-h-13 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-6 gap-y-2 px-4 py-2.5 transition-colors duration-100 hover:bg-muted sm:grid-cols-[minmax(0,1fr)_7rem_2rem]", anyCredit && "sm:grid-cols-[minmax(0,1fr)_minmax(0,14rem)_7rem_2rem]", !canManage && "grid-cols-1")} data-key-id={key.id} data-row>
        <div class="min-w-0">
          <div class="flex flex-wrap items-baseline gap-x-2.5 text-body-sm text-muted-foreground">
            <button type="button" class="min-h-6 min-w-0 rounded-sm text-left text-body font-medium text-foreground outline-hidden [overflow-wrap:anywhere] after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring" onclick={() => onOpen(key)}>{key.label}</button>
            {#if key.id === inUse && keys.length > 1}<span><StatusDot state="on" class="mr-1.5 align-middle" />In use</span>{:else if key.id === order[1]?.id}<span>Next</span>{/if}
            {#if key.id === provider.preferred_key_id}<span>{preferredLeads ? "Preferred" : "Preferred, on hold"}</span>{/if}
            {#if pinnedWhere(key, provider.base_path)}<span>First for {pinnedWhere(key, provider.base_path)}</span>{/if}
          </div>
          <p class="text-body-sm text-muted-foreground"><code class="font-mono text-caption">{key.key_hint}</code>{#each marks as word (word)}{" · "}<span class={word === VERIFICATION.invalid.label ? "text-destructive" : undefined} role={word === "Checking…" ? "status" : undefined}>{word}</span>{/each}</p>
        </div>
        {#if anyCredit}<div class="min-w-0 max-sm:order-1 max-sm:col-span-full">{#if key.credit}<CreditCell credit={key.credit} keyName={key.label} calm={draining || order.some((entry) => entry.id !== key.id)} />{:else}<span class={cn("text-body-sm text-muted-foreground", !draining && "max-sm:hidden")}>{draining && isUsable(key) ? "Not used: no monthly credit" : "No monthly credit"}</span>{/if}</div>{/if}
        <p class="text-body-sm text-muted-foreground max-sm:order-1 max-sm:col-span-full max-sm:-mt-1.5"><span class="sm:sr-only">Last used</span> <Timestamp value={key.last_used_at} fallback="Never used" /></p>
        {#if canManage}<span class="row-actions relative z-10 justify-end"><RowActions label={`Actions for ${key.label}`} actions={actions(key)} /></span>{/if}
      </li>
    {/each}
  </Panel>
</section>
