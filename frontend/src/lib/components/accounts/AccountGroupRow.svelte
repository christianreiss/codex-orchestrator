<script lang="ts">
  /**
   * Header row of one engine's account group on the Overview usage table, laid out like an account
   * row: Account (toggle, engine, account count and how many are usable), Status (the pool state
   * badge: logins first, OK only when every login is OK; near quota only when no usable account has
   * headroom; and the session total), then the caller's cells (pool meters, first reset, reading
   * age). The toggle is a labelled button with `aria-expanded`; the account rows follow as sibling
   * rows. Accounts shows each engine on its own tab with `AccountSummary` instead.
   */
  import type { Snippet } from "svelte";
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  import * as Table from "$lib/components/ui/table";
  import { Badge } from "$lib/components/ui/badge";
  import { ENGINE_META } from "$lib/constants/engines";
  import { cn } from "$lib/utils/cn";
  import { poolState, type EnginePool } from "./account-state";

  type Props = {
    pool: EnginePool;
    open: boolean;
    onToggle: () => void;
    /** The cells after Account and Status. */
    trailing: Snippet<[EnginePool]>;
  };
  let { pool, open, onToggle, trailing }: Props = $props();

  const meta = $derived(ENGINE_META[pool.engine]);
  const state = $derived(poolState(pool));
  const counts = $derived(`${pool.accounts.length} accounts${pool.usable.length < pool.accounts.length ? `, ${pool.usable.length} usable` : ""}`);
  const sessions = $derived(pool.accounts.reduce((sum, account) => sum + account.sessions.length, 0));
</script>

<Table.Row class="bg-muted/40 hover:bg-muted/40" data-testid="account-group">
  <Table.Cell>
    <button
      type="button"
      class="-ml-1 inline-flex min-h-9 items-start gap-2 rounded-md px-1 text-left font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      aria-expanded={open}
      onclick={onToggle}
    >
      <ChevronRight class={cn("mt-0.5 h-4 w-4 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")} aria-hidden="true" />
      <span class="grid">
        <span class="flex items-center gap-2"><span class={cn("h-2 w-2 shrink-0 rounded-full", meta.color)} aria-hidden="true"></span>{meta.label}</span>{" "}
        <span class="mt-0.5 text-body-sm font-normal text-muted-foreground">{counts}</span>
      </span>
    </button>
  </Table.Cell>
  <Table.Cell>
    <Badge variant={state.tone}>{state.label}</Badge>
    <p class="mt-0.5 text-body-sm text-muted-foreground">{sessions} active {sessions === 1 ? "session" : "sessions"}</p>
  </Table.Cell>
  {@render trailing(pool)}
</Table.Row>
