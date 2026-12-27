<script lang="ts">
  /**
   * The Overview's "Needs you" list (see needs-you.ts for what is counted). The page owns the reads
   * (`createNeedsYou`), so its verdict sentence and this list say the same counts.
   */
  import { resolve } from "$app/paths";
  import { flip } from "svelte/animate";
  import { slide } from "svelte/transition";
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  import { TONE_ICON } from "#lib/verdict/tone-icons.ts";
  import { Panel, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { motionMs } from "#lib/utils/motion.ts";
  import type { NeedsYouReads } from "./needs-you-state.svelte";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { authStore } from "#lib/stores/auth.ts";
  import type { NeedsYouId } from "./needs-you";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { createApproveInsecureMutation, createDenyInsecureMutation } from "#lib/api/insecure.ts";
  import { ACCESS_ALLOW_LABEL, ACCESS_ALLOW_MINUTES, ACCESS_DENY_LABEL } from "#lib/components/hosts/access-decision.ts";
  import { overviewKeys } from "#lib/api/overview.ts";
  import { agentSessionKeys, sendMutation } from "#lib/api/agentSessions.ts";
  import { refusal, refusedOnArrival } from "#lib/components/agents/conversation-gate.ts";
  import { agentName } from "#lib/components/agents/session-text.ts";
  import { quickAccess, quickAnswer } from "./needs-you-quick";

  /**
   * `hotPaces`: engines whose Too hot pace the Overview lead counts (C-16). A pace is never a row here;
   * while nothing else waits, the calm line names it instead of claiming that nothing needs you.
   */
  let { needs, hotPaces = [] }: { needs: NeedsYouReads; hotPaces?: string[] } = $props();
  const list = $derived(needs.list);

  // Direction A: the row's one action in place. Allow sends the one access default (contract
  // `access.allow.default_minutes`, 8 hours), the same as the access box and the Android app.
  const qc = useQueryClient();
  const approve = createApproveInsecureMutation(qc);
  const deny = createDenyInsecureMutation(qc);
  const send = sendMutation();
  const auth = $derived($authStore);
  const canAnswerHere = $derived(auth.can("agent_portal.manage") && auth.can("agent_portal.reveal_transcript"));
  const asking = $derived(needs.requests ? quickAccess(needs.requests) : null);
  const answer = $derived(needs.sessions ? quickAnswer(needs.sessions, canAnswerHere) : null);

  /** One in-place action at a time; its outcome stays beside the row (INT-5). */
  let acting = $state<string | null>(null);
  let outcome = $state<{ row: NeedsYouId; tone: "error" | "unknown"; text: string } | null>(null);
  let denyOpen = $state(false);

  async function act(row: NeedsYouId, label: string, work: () => Promise<string | null>, refresh: readonly unknown[]): Promise<void> {
    if (acting) return;
    acting = label;
    outcome = null;
    try {
      const refused = await work();
      if (refused) outcome = { row, tone: "error", text: refused };
    } catch (error) {
      const text = refusal(error);
      outcome = text
        ? { row, tone: "error", text }
        : { row, tone: "unknown", text: "The server did not confirm this. Check the owning page before trying again." };
    } finally {
      acting = null;
      void qc.invalidateQueries({ queryKey: refresh as unknown[] });
    }
  }
  const allow = () => {
    const id = asking?.request.id;
    if (id !== undefined) void act("approvals", "Allowing…", async () => { await approve.mutateAsync({ id, duration_minutes: ACCESS_ALLOW_MINUTES }); return null; }, overviewKeys.insecure);
  };
  const confirmDeny = () => {
    denyOpen = false;
    const id = asking?.request.id;
    if (id !== undefined) void act("approvals", "Denying…", async () => { await deny.mutateAsync({ id }); return null; }, overviewKeys.insecure);
  };
  const choose = (value: string, label: string) => {
    const target = answer;
    if (!target) return;
    void act("agents", `Sending "${label}"…`, async () => {
      const result = await send.mutateAsync({ id: target.agent.id, content: value, prompt: target.prompt, metadata: { choice_value: value } });
      return refusedOnArrival(result, agentName(target.agent), Date.now());
    }, agentSessionKeys.list);
  };

  /** The row's name opens its owner; the whole row is its target, the buttons lie above it. */
  const ROW_LINK = "rounded-sm font-medium outline-hidden [overflow-wrap:anywhere] after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring";

  const listed = (labels: string[]) => new Intl.ListFormat("en", { type: "conjunction" }).format(labels);
  /** Up to three names in full; of a longer list the first two and how many more. */
  const named = (entries: readonly { label: string }[]) => {
    const labels = entries.map((entry) => entry.label);
    return labels.length <= 3 ? listed(labels) : listed([...labels.slice(0, 2), `${labels.length - 2} more`]);
  };
  const all = (entries: readonly { label: string }[]) => (entries.length > 3 ? listed(entries.map((entry) => entry.label)) : undefined);
  const retry = () => needs.retry();
</script>

{#snippet access(asked: NonNullable<typeof asking>)}
  <a href={resolve(list.rows.find((row) => row.id === "approvals")?.href.slice(1) ?? "hosts")} class={ROW_LINK}><span><span class="font-mono text-body-sm">{asked.request.fqdn || "A host"}</span> is asking for access</span></a>
  <span class="block text-body-sm text-muted-foreground">{asked.request.live === false ? "Nobody is waiting on it" : "Waiting in a terminal"}{asked.request.request_ip ? `, from ${asked.request.request_ip}` : ""}{#if asked.request.requested_at}, asked <Timestamp value={asked.request.requested_at} live />{/if}</span>
{/snippet}

<section aria-labelledby="needs-you-title">
  <!-- The sentence above already says it; the heading is for those who navigate by headings. -->
  <h2 id="needs-you-title" class="sr-only">Needs you</h2>
  {#if list.rows.length}
    <Panel as="ul" label="Needs you">
      {#each list.rows as row (row.id)}
        {@const quick = row.id === "approvals" && asking ? "access" : row.id === "agents" && answer ? "answer" : null}
        <li class="relative flex items-start gap-3 px-4 py-3 text-body transition-colors hover:bg-muted/60" data-tone={row.tone} data-quick={quick ?? undefined} animate:flip={{ duration: motionMs(220) }} out:slide={{ duration: motionMs(180) }}>
          <!-- One icon per tone (VRD-1, lib/verdict/tone-icons.ts): "!" for what waits on the operator, "×" for a failure such as a rejected sign-in; the words carry the state. -->
          {#if row.tone === "danger"}<TONE_ICON.danger class="mt-px h-5 w-5 shrink-0 text-destructive" aria-hidden="true" data-glyph="cross" />
          {:else if row.tone === "info"}<TONE_ICON.info class="mt-px h-5 w-5 shrink-0 text-info" aria-hidden="true" data-glyph="info" />
          {:else}<TONE_ICON.warning class="mt-px h-5 w-5 shrink-0 text-warning" aria-hidden="true" data-glyph="warning" />{/if}
          <div class="flex min-w-0 flex-1 flex-col gap-x-6 gap-y-2.5 sm:flex-row sm:flex-wrap sm:items-center">
            <div class="min-w-0 flex-1 sm:basis-72">
              {#if quick === "access" && asking}{@render access(asking)}
              {:else if quick === "answer" && answer}
                <a href={resolve(`agents?session=${encodeURIComponent(answer.agent.id)}`)} class={ROW_LINK}>{agentName(answer.agent)} asks</a>
                <span class="block whitespace-normal break-words text-body-sm text-muted-foreground">{answer.question}</span>
              {:else}
                <a href={resolve(row.href.slice(1))} class={ROW_LINK} data-tone={row.tone}>{row.text}</a>
                {#if row.detail}<span class="block text-body-sm text-muted-foreground">{row.detail}</span>{/if}
              {/if}
              {#if outcome && outcome.row === row.id}
                <!-- Its tone's glyph (tone-icons.ts): × for a refusal, ! for an outcome the server did not confirm. -->
                <p role="alert" class={cn("mt-1 flex items-start gap-1.5 text-body-sm", outcome.tone === "error" ? "text-destructive" : "text-warning")} data-testid="needs-you-outcome">
                  {#if outcome.tone === "error"}<TONE_ICON.danger class="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" data-glyph="cross" />{:else}<TONE_ICON.warning class="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" data-glyph="warning" />{/if}
                  <span class="min-w-0">{outcome.text}</span>
                </p>
              {/if}
            </div>
            {#if quick === "access" && asking}
              <div class="relative z-10 flex flex-wrap items-center gap-2" role="group" aria-label={`Answer the access request from ${asking.request.fqdn}`}>
                {#if acting}<span class="text-body-sm text-muted-foreground" role="status">{acting}</span>{/if}
                <Button size="sm" class="pointer-coarse:min-h-11" disabled={acting !== null} onclick={allow}>{ACCESS_ALLOW_LABEL}</Button>
                <Button size="sm" variant="outline" class="pointer-coarse:min-h-11 pointer-coarse:min-w-11" disabled={acting !== null} onclick={() => (denyOpen = true)}>{ACCESS_DENY_LABEL}</Button>
              </div>
            {:else if quick === "answer" && answer}
              <div class="relative z-10 flex flex-wrap items-center gap-2" role="group" aria-label={`Answer ${agentName(answer.agent)}`}>
                {#if acting}<span class="text-body-sm text-muted-foreground" role="status">{acting}</span>{/if}
                {#each answer.choices as choice (choice.value)}
                  <Button size="sm" variant="outline" class="pointer-coarse:min-h-11 pointer-coarse:min-w-11" disabled={acting !== null} onclick={() => choose(choice.value, choice.label)}>{choice.label}</Button>
                {/each}
              </div>
            {:else}<ChevronRight class="h-4 w-4 shrink-0 text-muted-foreground max-sm:hidden" aria-hidden="true" />{/if}
          </div>
        </li>
      {/each}
    </Panel>
  {/if}
  {#if list.denied.length}
    <p class={cn("text-body-sm text-muted-foreground", list.rows.length && "mt-2")} title={all(list.denied)} data-testid="needs-you-denied">
      No access to {named(list.denied)}, so anything waiting there is not listed here.
    </p>
  {/if}
  {#if list.failed.length}
    <div class={cn("flex flex-wrap items-center gap-2 text-body-sm text-warning", list.rows.length && "mt-2")} role="alert" data-testid="needs-you-failed">
      <TONE_ICON.warning class="h-4 w-4 shrink-0" aria-hidden="true" data-glyph="warning" />
      <p class="min-w-0 flex-1 basis-32" title={all(list.failed)}>Could not check {named(list.failed)}, so something waiting there may not be listed.</p>
      <Button size="sm" variant="outline" class="shrink-0" onclick={retry}>Retry</Button>
    </div>
  {:else if list.calm && hotPaces.length}
    <p class="text-body text-muted-foreground" data-testid="needs-you-pace">
      Nothing waits in this list. {hotPaces.length === 1 ? `${hotPaces[0]}'s pace runs` : `${hotPaces.slice(0, -1).join(", ")} and ${hotPaces.at(-1)} run`} too hot: see <a href="#usage" class="underline underline-offset-2 hover:text-foreground">Usage</a>.
    </p>
  {:else if list.calm}
    <p class="text-body text-muted-foreground">Nothing needs you right now.</p>
  {:else if list.pending && !list.rows.length}
    <p class="text-body text-muted-foreground">Checking what needs you…</p>
  {/if}
  {#if list.notices.length}
    <!-- What waits on an operator with a capability this one lacks (D-8): plain words, no tone, glyph or count. -->
    <ul class="mt-2 space-y-1 text-body-sm text-muted-foreground" aria-label="Waiting for another operator" data-testid="needs-you-notices">
      {#each list.notices as notice (notice.id)}
        <li><a href={resolve(notice.href.slice(1))} class="rounded-sm underline-offset-2 [overflow-wrap:anywhere] hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring">{notice.text}</a></li>
      {/each}
    </ul>
  {/if}
</section>

<ConfirmDialog
  bind:open={denyOpen}
  title={`Deny ${asking?.request.fqdn || "this host"}?`}
  description="The waiting request is refused and the host gets no credentials now. It has to ask again for access."
  confirmLabel={ACCESS_DENY_LABEL}
  destructive
  onConfirm={confirmDeny}
/>
