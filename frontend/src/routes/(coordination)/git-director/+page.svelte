<script lang="ts">
  /** Git merges: who wants to merge what where and whether it may, the worktrees agents work in, and how both ended. */
  import { toast } from "svelte-sonner";
  import Settings2 from "@lucide/svelte/icons/settings-2";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import GitDetail from "#lib/components/git-director/GitDetail.svelte";
  import GitTable from "#lib/components/git-director/GitTable.svelte";
  import { buildGitRows, findRow, gitVerdict, mergeName, mergeState, parseGitView, rowAgent, type GitRow, type GitSelection, type GitView } from "#lib/components/git-director/git-rows.ts";
  import TabNav from "#lib/components/layout/TabNav.svelte";
  import { IconAction, Notice, PageShell, rowReport, StateBlock, Toolbar } from "#lib/components/page/index.ts";
  import GitCommitSettingsSection from "#lib/components/settings/GitCommitSettingsSection.svelte";
  import ModuleOptions from "#lib/components/settings/ModuleOptions.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { gitDirectorClonesQuery, gitDirectorDecideMutation, gitDirectorEvictMutation, gitDirectorStateMutation, gitDirectorStateQuery } from "#lib/api/gitDirector.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { UrlFilters } from "#lib/utils/url-filters.svelte.ts";

  const stateQuery = gitDirectorStateQuery();
  const clones = gitDirectorClonesQuery();
  const canMutate = $derived($authStore.can("git_director.manage"));

  const view = $derived(parseGitView(page.url.searchParams.get("view"), page.url.searchParams.get("tab")));
  const filterState = new UrlFilters({ q: "" });
  const listed = $derived(clones.data?.clones);
  const total = $derived(listed && buildGitRows(listed, view).length);
  const rows = $derived(listed && buildGitRows(listed, view, filterState.values.q));
  /** The address of a view; the search goes with it. */
  function address(kind: GitView): string {
    const query = new URLSearchParams();
    if (kind !== "merges") query.set("view", kind);
    if (filterState.values.q) query.set("q", filterState.values.q);
    return resolve("git-director") + (query.size ? `?${query}` : "");
  }
  function tab(kind: GitView, label: string, counted?: "leases" | "worktrees") {
    const amount = counted && listed?.reduce((sum, clone) => sum + clone[counted].length, 0);
    return { href: address(kind), label, active: view === kind, badge: amount || undefined };
  }
  const tabs = $derived([tab("merges", "Merges", "leases"), tab("worktrees", "Worktrees", "worktrees"), tab("history", "History")]);
  const off = $derived(stateQuery.data?.enabled === false);
  const verdict = $derived(listed && !clones.isError && !off ? gitVerdict(listed) : null);

  // The options also open by address: `?view=settings` and `#git-commit-messages`.
  const optionsLinked = $derived(page.url.searchParams.get("view") === "settings" || page.url.hash === "#git-commit-messages");
  let optionsOpen = $state(false);
  function closeOptions() {
    optionsOpen = false;
    if (optionsLinked) void goto(address("merges"), { replace: true, reset: false });
  }

  let selection = $state<GitSelection | null>(null);
  let detailOpen = $state(false);
  const selected = $derived(findRow(listed ?? [], selection));
  function show(next: GitSelection) {
    selection = { kind: next.kind, id: next.id };
    detailOpen = true;
  }

  const toggle = gitDirectorStateMutation({
    onSuccess: (data) => toast.success(data.enabled ? "Git merges enabled; hosts pick it up on their next launch" : "Git merges disabled; what is registered stays"),
  });
  const done = (words: string) => () => { askOpen = false; detailOpen = false; toast.success(words); };
  const decide = gitDirectorDecideMutation({ meta: { inlineError: true }, onSuccess: done("Decision saved") });
  const evict = gitDirectorEvictMutation({ meta: { inlineError: true }, onSuccess: done("Worktree released") });

  // Every override asks first, naming the object and what follows; a refusal stays in that question.
  type Ask = { kind: "allow" | "deny" | "release"; id: string; text: string; files?: readonly string[] };
  const ASK = {
    allow: { title: "Allow this merge anyway?", action: "Allow merge" },
    deny: { title: "Deny this merge?", action: "Deny merge" },
    release: { title: "Release this worktree?", action: "Release worktree" },
  } as const;
  const SHOWN = 6;
  let ask = $state.raw<Ask | null>(null);
  let askOpen = $state(false);
  const refusal = $derived(ask?.kind === "release" ? evict.error : decide.error);
  function question(row: GitRow, kind: Ask["kind"]): Ask | null {
    const who = rowAgent(row)?.username ?? "the agent";
    if (row.kind === "worktree") return { kind: "release", id: row.id, text: `${row.worktree.worktree_path} is no longer reserved for ${who}. Its open merge requests are withdrawn.` };
    if (row.kind !== "lease") return null;
    const { clone, lease } = row;
    const name = mergeName(clone, lease);
    if (kind === "deny") return { kind, id: row.id, text: `${name} ends here. The agent of ${who} ${lease.verdict === "allow" ? "must stop merging" : "is told"}.` };
    const holder = mergeState(clone, lease).holder?.name;
    return { kind: "allow", id: row.id, files: lease.overlap, text: `${name} may merge at once${holder ? `, although ${holder} is still merging into ${lease.target_branch}` : ", although it was told to wait"}.${!lease.overlap.length ? "" : holder ? " Both change:" : " Another merge changes the same files:"}` };
  }
  function confirmFirst(row: GitRow, kind: Ask["kind"]) {
    decide.reset();
    evict.reset();
    ask = question(row, kind);
    askOpen = ask !== null;
  }
  function confirmed() {
    if (!ask) return;
    if (ask.kind === "release") evict.mutate(ask.id);
    else decide.mutate({ id: ask.id, verdict: ask.kind });
  }
</script>

<PageShell title="Git merges" {verdict} phoneVerdict="hidden" width="wide" inlineActions>
  {#snippet actions()}<IconAction label="Git merges options" onclick={() => (optionsOpen = true)}><Settings2 aria-hidden="true" /></IconAction>{/snippet}

  {#if stateQuery.isError && !clones.isError}<StateBlock state={stateQuery.data ? "stale" : "error"} cause={stateQuery.error} message={`Could not check whether merges are decided: ${stateQuery.error.message}`} onRetry={() => void stateQuery.refetch()} retryLabel="Retry git merges state" />{/if}
  {#if off}
    <Notice title="Git merges are off" description="Nobody decides who may merge. What is registered stays.">
      {#snippet action()}{#if canMutate}<Button variant="outline" size="sm" disabled={toggle.isPending} onclick={() => toggle.mutate(true)}>Turn on</Button>{/if}{/snippet}
    </Notice>
  {/if}

  <TabNav items={tabs} aria-label="Git merges sections" />
  {#if clones.isPending || total || filterState.active}<Toolbar bind:search={filterState.values.q} searchPlaceholder="Search branches, agents, hosts" count={filterState.active && rows ? `${rows.length} of ${total}` : undefined} />{/if}

  <GitTable {rows} {view} loading={clones.isPending} error={clones.error ?? null} filtered={filterState.active} onRetry={() => { void clones.refetch(); if (stateQuery.isError) void stateQuery.refetch(); }} onClear={() => filterState.clear()} onOpen={show} />
</PageShell>

<GitDetail open={detailOpen} row={selected} {canMutate} busy={decide.isPending || evict.isPending} onClose={() => (detailOpen = false)} onSelect={show} onAsk={confirmFirst} />

<ModuleOptions
  title="Git merges" label="Enable git merges" description="Agents ask before they merge into a shared branch"
  open={optionsOpen || optionsLinked} onClose={closeOptions}
  enabled={stateQuery.data?.enabled} report={rowReport(toggle, stateQuery)} needs={!canMutate && "git_director.manage"} onToggle={(enabled) => toggle.mutate(enabled)}
>
  {#snippet info()}<p>Off: nobody decides merges and agents no longer see each other's worktrees. What is registered stays.</p><p>Hosts pick it up on their next launch.</p>{/snippet}
  <GitCommitSettingsSection />
</ModuleOptions>

<ConfirmDialog
  open={askOpen}
  onClose={() => (askOpen = false)}
  title={ASK[ask?.kind ?? "deny"].title}
  description={ask?.text ?? ""}
  confirmLabel={ASK[ask?.kind ?? "deny"].action}
  destructive={ask?.kind !== "allow"}
  busy={decide.isPending || evict.isPending}
  error={refusal ? `Not saved: ${refusal.message}` : null}
  onConfirm={confirmed}
>
  {#if ask?.files?.length}
    <ul class="space-y-0.5 font-mono text-body-sm" aria-label="Files both change">
      {#each ask.files.slice(0, SHOWN) as path (path)}<li class="break-all">{path}</li>{/each}
      {#if ask.files.length > SHOWN}<li class="font-sans text-muted-foreground">and {ask.files.length - SHOWN} more</li>{/if}
    </ul>
  {/if}
</ConfirmDialog>
