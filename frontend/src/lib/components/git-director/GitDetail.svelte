<script lang="ts">
  /** One merge request, worktree or finished entry in a side sheet: how it stands, the facts, and what an operator may override. */
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import { Fact, Facts, ReadOnly, StateBlock, StatusDot, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import Branches from "./Branches.svelte";
  import { agentLabel, decisionWords, endState, holderOf, mergeState, plainReason, repoName, rowAgent, sourceBranch, staleLabel, type GitRow, type GitSelection } from "./git-rows";

  type Props = {
    open: boolean;
    /** Null once the entry is gone from the registry. */
    row: GitRow | null;
    canMutate: boolean;
    busy: boolean;
    onClose: () => void;
    onSelect: (selection: GitSelection) => void;
    /** An override was asked for; the page puts the question. */
    onAsk: (row: GitRow, kind: "allow" | "deny" | "release") => void;
  };
  let { open, row, canMutate, busy, onClose, onSelect, onAsk }: Props = $props();

  const agent = $derived(row && rowAgent(row));
  const worktree = $derived(row?.kind === "worktree" ? row.worktree : null);
  const lease = $derived(row?.kind === "lease" ? row.lease : null);
  const ended = $derived(row?.kind === "recent" ? row.request : null);
  const request = $derived(lease ?? ended);
  const now = $derived(row && lease ? mergeState(row.clone, lease) : null);
  const end = $derived(ended && endState(ended));
  const reason = $derived(request ? plainReason(request.reason) : null);
  /** While another merge holds the branch the server lets nobody past it: the way there is to deny that one. */
  const allowable = $derived(!!row && lease?.verdict === "wait" && !holderOf(row.clone, lease));
</script>

{#snippet copied(label: string, value: string, shown = value)}
  <Fact {label}><span class="flex items-start gap-1"><span class="min-w-0 break-all font-mono text-body-sm">{shown}</span><CopyButton {value} variant="ghost" size="icon-sm" class="-my-1.5 shrink-0" subject={label.toLowerCase()} toastMessage={`${label} copied`} /></span></Fact>
{/snippet}
{#snippet files(label: string, paths: readonly string[], none: string)}
  <Fact {label}>{#each paths as path (path)}<span class="block break-all font-mono text-body-sm">{path}</span>{:else}<span class="text-muted-foreground">{none}</span>{/each}</Fact>
{/snippet}

<Sheet.Root {open} onOpenChange={(next) => { if (!next) onClose(); }}>
  <Sheet.Content side="right" class="flex w-full flex-col gap-5 sm:max-w-xl">
    <Sheet.Header>
      <Sheet.Title class={["[overflow-wrap:anywhere]", request && "font-mono text-body-lg"]}>
        {#if !row}No longer listed{:else if request}<Branches from={sourceBranch(row.clone, request)} into={request.target_branch} />{:else}{agent?.task ?? agent?.branch ?? "Detached worktree"}{/if}
      </Sheet.Title>
      <Sheet.Description>{#if row}{repoName(row.clone.repo_root)} on {row.clone.fqdn ?? `host ${row.clone.host_id}`}{:else}It ended or was released.{/if}</Sheet.Description>
    </Sheet.Header>

    {#if !row}
      <StateBlock state="empty" message="Nothing to show" />
    {:else}
      <div class="space-y-1">
        <p class="flex flex-wrap items-baseline gap-x-2 text-body font-medium">
          {#if now}
            <StatusDot state={now.dot} class="translate-y-[-1px]" /><span class={now.dot === "failed" ? "text-destructive" : undefined}>{now.words}</span>
            {#if now.holder}{@const holder = now.holder}<button type="button" class="rounded-sm text-left font-mono text-body-sm text-primary outline-hidden [overflow-wrap:anywhere] hover:underline focus-visible:ring-2 focus-visible:ring-ring" onclick={() => onSelect({ kind: "lease", id: holder.id })}>{holder.name}</button>
            {:else if lease?.verdict === "allow" && now.note}<span class="font-normal text-muted-foreground">{now.note}</span>{/if}
          {:else if end}{end.words}{#if end.words === "Merged" && end.note}<span class="font-mono text-body-sm font-normal text-muted-foreground">{end.note}</span>{/if}
          {:else if worktree}<StatusDot state={worktree.status === "uncertain" ? "off" : "on"} class="translate-y-[-1px]" />{worktree.status === "uncertain" ? "Owner disconnected" : "In use"}
          {:else if row.kind === "stale"}{staleLabel(row.stale.status)}{/if}
        </p>
        {#if reason}<p class="text-body text-muted-foreground">{reason}</p>{/if}
        {#if worktree?.status === "uncertain"}<p class="text-body text-muted-foreground">It frees itself if the session does not come back.</p>{/if}
      </div>

      <Facts>
        <Fact label="Agent">{#if agent}<span class="flex items-baseline gap-1.5">{#if agent.engine}<EngineMark engine={agent.engine} labelled class="self-center" />{/if}<span class="min-w-0 [overflow-wrap:anywhere]">{agentLabel(agent)}{#if agent.agent_name}<span class="text-muted-foreground">{" "}as {agent.username}</span>{/if}</span></span>{:else}—{/if}</Fact>
        {#if request && agent?.task}<Fact label="Task" value={agent.task} />{/if}
        {#if !request}<Fact label="Branch" mono><Branches from={agent?.branch ?? "Detached"} into={worktree?.target_branch} /></Fact>{/if}
        {#if request}{@render files("Same files", request.overlap, "None")}{/if}
        {#if worktree}{@render files("Will change", worktree.declared_paths, "Not declared")}{/if}
        {#if agent}{@render copied("Worktree", agent.worktree_path)}{/if}
        {#if worktree?.head_sha}{@render copied("Commit", worktree.head_sha, worktree.head_sha.slice(0, 12))}{/if}
        {#if row.clone.repo_root !== agent?.worktree_path}{@render copied("Repository", row.clone.repo_root)}{/if}
        <Fact label="Remote" mono value={row.clone.remote_url ?? "None"} />
        {#if request}
          <Fact label="Decision" value={decisionWords(request)} />
          <Fact label="Asked"><Timestamp value={request.requested_at} /></Fact>
          {#if lease?.lease_expires_at && lease.verdict === "allow"}<Fact label="May merge until"><Timestamp value={lease.lease_expires_at} absolute /></Fact>{/if}
          {#if ended?.completed_at}<Fact label="Ended"><Timestamp value={ended.completed_at} /></Fact>{/if}
        {/if}
        {#if worktree}
          <Fact label="Last request"><Timestamp value={worktree.heartbeat_at} /></Fact>
          <Fact label="Reserved">{#if worktree.expires_at}Until <Timestamp value={worktree.expires_at} absolute />{:else}While its session is connected{/if}</Fact>
          <Fact label="Messages" value={worktree.agent_address_bound ? "The agent can be messaged" : "No agent address known"} />
        {/if}
        {#if row.kind === "stale"}
          <Fact label="Last seen"><Timestamp value={row.stale.last_seen_at} /></Fact>
          {#if row.stale.released_at}<Fact label="Ended"><Timestamp value={row.stale.released_at} /></Fact>{/if}
        {/if}
      </Facts>
    {/if}

    {#if row && (lease || worktree)}
      <Sheet.Footer>
        {#if !canMutate}<ReadOnly needs="git_director.manage" class="mr-auto" />
        {:else if lease}
          <Button variant="outline" disabled={busy} onclick={() => onAsk(row, "deny")}>Deny</Button>
          {#if allowable}<Button variant="outline" disabled={busy} onclick={() => onAsk(row, "allow")}>Allow anyway</Button>{/if}
        {:else}
          <Button variant="outline" disabled={busy} onclick={() => onAsk(row, "release")}>Release worktree</Button>
        {/if}
      </Sheet.Footer>
    {/if}
  </Sheet.Content>
</Sheet.Root>
