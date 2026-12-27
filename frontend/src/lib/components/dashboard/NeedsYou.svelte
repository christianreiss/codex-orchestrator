<script lang="ts">
  /**
   * The Overview's "Needs you" list (see needs-you.ts for what is counted). The page owns the reads
   * (`createNeedsYou`), so its verdict sentence and this list say the same counts.
   */
  import { resolve } from "$app/paths";
  import { flip } from "svelte/animate";
  import { fade, slide } from "svelte/transition";
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  import { TONE_ICON } from "#lib/verdict/tone-icons.ts";
  import { Panel, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { motionMs } from "#lib/utils/motion.ts";
  import type { NeedsYouReads } from "./needs-you-state.svelte";
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { authStore } from "#lib/stores/auth.ts";
  import type { NeedsYouId } from "./needs-you";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { createApproveInsecureMutation, createDenyInsecureMutation } from "#lib/api/insecure.ts";
  import { ACCESS_ALLOW_LABEL, ACCESS_ALLOW_MINUTES, ACCESS_DENY_LABEL } from "#lib/components/hosts/access-decision.ts";
  import { overviewKeys } from "#lib/api/overview.ts";
  import { agentSessionKeys, sendMutation } from "#lib/api/agentSessions.ts";
  import { boardKeys, fetchBoardMembers, runBoardWrite } from "#lib/api/board.ts";
  import { refusal, refusedOnArrival, refusedReason } from "#lib/components/agents/conversation-gate.ts";
  import { agentName } from "#lib/components/agents/session-text.ts";
  import { consolePrincipal, newRequestId, principalName } from "#lib/components/board/board-model.ts";
  import { quickAccess, quickAnswer, quickQuestion, type QuickAccess } from "./needs-you-quick";

  /**
   * `hotPaces`: engines whose Too hot pace the Overview lead counts (C-16). A pace is never a row here;
   * while nothing else waits, the calm line names it instead of claiming that nothing needs you.
   * `rowsOnly`: the page says below why the rest is missing, so this list only shows what it has (INT-7).
   */
  let { needs, hotPaces = [], rowsOnly = false }: { needs: NeedsYouReads; hotPaces?: string[]; rowsOnly?: boolean } = $props();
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
  const me = $derived(consolePrincipal(auth.user));
  const question = $derived(needs.inbox ? quickQuestion(needs.inbox, me) : null);
  const people = createQuery(() => ({ queryKey: boardKeys.members(question?.project ?? ""), queryFn: () => fetchBoardMembers(question?.project ?? ""), enabled: !!question?.project }));
  /** Until the project's people are read, the kind says who asks: the number is no name. */
  const asker = $derived(!question ? "" : people.data || people.isError ? principalName(question.authorId, people.data?.members, me) : question.authorId.startsWith("agent:") ? "An agent" : "Somebody");

  /** One in-place action at a time; its outcome stays beside the row (INT-5). */
  type Outcome = { tone: "error" | "unknown"; text: string };
  const UNCONFIRMED = "The server did not confirm this. Check the owning page before trying again.";
  let acting = $state.raw<{ row: NeedsYouId; label: string } | null>(null);
  let outcome = $state.raw<(Outcome & { row: NeedsYouId }) | null>(null);

  async function act(row: NeedsYouId, label: string, work: () => Promise<Outcome | null>, ...refresh: (readonly unknown[])[]): Promise<void> {
    if (acting) return;
    acting = { row, label };
    outcome = null;
    try {
      const failed = await work();
      if (failed) outcome = { row, ...failed };
    } catch (error) {
      const text = refusal(error);
      outcome = text ? { row, tone: "error", text } : { row, tone: "unknown", text: UNCONFIRMED };
    } finally {
      acting = null;
      for (const queryKey of refresh) void qc.invalidateQueries({ queryKey });
    }
  }
  const allow = (request: QuickAccess["request"]) => void act("approvals", "Allowing…", async () => { await approve.mutateAsync({ id: request.id, duration_minutes: ACCESS_ALLOW_MINUTES }); return null; }, overviewKeys.insecure);
  const choose = (value: string, label: string) => {
    const target = answer;
    if (!target) return;
    void act("agents", `Sending "${label}"…`, async () => {
      const result = await send.mutateAsync({ id: target.agent.id, content: value, prompt: target.prompt, metadata: { choice_value: value } });
      const text = refusedOnArrival(result, agentName(target.agent), Date.now());
      return text ? { tone: "error", text } : null;
    }, agentSessionKeys.list);
  };
  /** One request id per answer, kept until the server has taken it: a second try is not a second answer. */
  const replies = new Map<string, string>();
  const reply = (choiceId: string, label: string) => {
    const target = question;
    if (!target) return;
    const intent = `${target.id} ${choiceId}`;
    const requestId = replies.get(intent) ?? newRequestId();
    replies.set(intent, requestId);
    void act("questions", `Sending "${label}"…`, async () => {
      const result = await runBoardWrite("question_reply", { question_id: target.id, choice_id: choiceId }, requestId);
      if (!result.ok) return result.uncertain ? { tone: "unknown", text: `${result.message} Try again: it is not sent twice.` } : { tone: "error", text: result.message };
      replies.delete(intent);
      return null;
    }, ["board-inbox"], boardKeys.all);
  };

  /** The request the Deny question names. The row may go on to another host meanwhile; the question and its answer do not. */
  let denying = $state.raw<{ id: number; name: string } | null>(null);
  let denyOpen = $state(false);
  const denyError = $derived(deny.error ? (refusedReason(deny.error) ?? UNCONFIRMED) : null);
  const askDeny = (request: QuickAccess["request"]) => {
    deny.reset();
    denying = { id: request.id, name: request.fqdn || "this host" };
    denyOpen = true;
  };
  async function confirmDeny() {
    if (!denying) return;
    try {
      await deny.mutateAsync({ id: denying.id });
      denyOpen = false;
    } catch { /* The question stays open and says why. */ }
    void qc.invalidateQueries({ queryKey: overviewKeys.insecure });
  }

  /** Only a list that empties before the operator's eyes earns the sentence its entrance; a calm start just stands there. */
  let hadRows = false;
  $effect.pre(() => { if (list.rows.length) hadRows = true; });
  const arrival = () => (hadRows ? { delay: motionMs(140), duration: motionMs(240) } : { duration: 0 });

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

{#snippet access(request: QuickAccess["request"])}
  <a href={resolve(list.rows.find((row) => row.id === "approvals")?.href.slice(1) ?? "hosts")} class={ROW_LINK}><span><span class="font-mono text-body-sm">{request.fqdn || "A host"}</span> is asking for access</span></a>
  <span class="block text-body-sm text-muted-foreground">{request.live === false ? "Nobody is waiting on it" : "Waiting in a terminal"}{request.request_ip ? `, from ${request.request_ip}` : ""}{#if request.requested_at}, asked <Timestamp value={request.requested_at} live />{/if}</span>
{/snippet}

<!-- Who asks, and the whole question: read like a line of a conversation. -->
{#snippet asks(href: string, who: string, verb: string, text: string)}
  <a href={resolve(href)} class={ROW_LINK}>{who} {verb}</a>
  {#if text}<span class="block whitespace-normal break-words text-body-sm text-muted-foreground">{text}</span>{/if}
{/snippet}

{#snippet working(row: NeedsYouId)}{#if acting?.row === row}<span class="text-body-sm text-muted-foreground" role="status">{acting.label}</span>{/if}{/snippet}

{#snippet answers(row: NeedsYouId, who: string, choices: readonly { value: string; label: string }[], recommended: string | null, pick: (value: string, label: string) => void)}
  <div class="relative z-10 flex flex-wrap items-center gap-2" role="group" aria-label={`Answer ${who}`}>
    {@render working(row)}
    {#each choices as choice (choice.value)}
      <Button size="sm" variant="outline" class="h-auto min-h-8 max-w-full whitespace-normal py-1.5 text-left pointer-coarse:min-h-11 pointer-coarse:min-w-11" disabled={acting !== null} onclick={() => pick(choice.value, choice.label)}>{choice.label}{#if choice.value === recommended}{" "}<span class="font-normal text-muted-foreground">recommended</span>{/if}</Button>
    {/each}
  </div>
{/snippet}

<section aria-labelledby="needs-you-title">
  <!-- The sentence above already says it; the heading is for those who navigate by headings. -->
  <h2 id="needs-you-title" class="sr-only">Needs you</h2>
  {#if list.rows.length}
    <!-- A row slides out only while others stay: the list itself leaves with its last one. -->
    <div out:slide={{ duration: motionMs(200) }}>
      <Panel as="ul" label="Needs you">
        {#each list.rows as row (row.id)}
          {@const here = (row.id === "approvals" && !!asking) || (row.id === "agents" && !!answer) || (row.id === "questions" && !!question?.choices.length)}
          <li class="relative flex items-start gap-3 px-4 py-3 text-body transition-colors hover:bg-muted/60" data-tone={row.tone} animate:flip={{ duration: motionMs(220) }} out:slide={{ duration: motionMs(180) }}>
            <!-- One icon per tone (VRD-1, lib/verdict/tone-icons.ts): "!" for what waits on the operator, "×" for a failure such as a rejected sign-in; the words carry the state. -->
            {#if row.tone === "danger"}<TONE_ICON.danger class="mt-px h-5 w-5 shrink-0 text-destructive" aria-hidden="true" data-glyph="cross" />
            {:else if row.tone === "info"}<TONE_ICON.info class="mt-px h-5 w-5 shrink-0 text-info" aria-hidden="true" data-glyph="info" />
            {:else}<TONE_ICON.warning class="mt-px h-5 w-5 shrink-0 text-warning" aria-hidden="true" data-glyph="warning" />{/if}
            <div class="flex min-w-0 flex-1 flex-col gap-x-6 gap-y-2.5 sm:flex-row sm:flex-wrap sm:items-center">
              <div class="min-w-0 flex-1 sm:basis-72">
                {#if row.id === "approvals" && asking}{@render access(asking.request)}
                {:else if row.id === "agents" && answer}{@render asks(`agents?session=${encodeURIComponent(answer.agent.id)}`, agentName(answer.agent), "asks", answer.question)}
                {:else if row.id === "questions" && question?.only}{@render asks(row.href.slice(1), asker, question.asks, question.text)}
                {:else}
                  <a href={resolve(row.href.slice(1))} class={ROW_LINK} data-tone={row.tone}>{row.text}</a>
                  {#if row.id === "questions" && question?.text}<span class="block truncate text-body-sm text-muted-foreground">Newest from {asker}: {question.text}</span>{/if}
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
              {#if row.id === "approvals" && asking}
                <div class="relative z-10 flex flex-wrap items-center gap-2" role="group" aria-label={`Answer the access request from ${asking.request.fqdn}`}>
                  {@render working(row.id)}
                  <Button size="sm" class="pointer-coarse:min-h-11" disabled={acting !== null} onclick={() => allow(asking.request)}>{ACCESS_ALLOW_LABEL}</Button>
                  <Button size="sm" variant="outline" class="pointer-coarse:min-h-11 pointer-coarse:min-w-11" disabled={acting !== null} onclick={() => askDeny(asking.request)}>{ACCESS_DENY_LABEL}</Button>
                </div>
              {:else if row.id === "agents" && answer}{@render answers(row.id, agentName(answer.agent), answer.choices, null, choose)}
              {:else if row.id === "questions" && question?.choices.length}{@render answers(row.id, asker, question.choices.map(({ id, label }) => ({ value: id, label })), question.recommended, reply)}{/if}
            </div>
            {#if !here}<ChevronRight class="h-4 w-4 shrink-0 self-center text-muted-foreground" aria-hidden="true" />{/if}
          </li>
        {/each}
      </Panel>
    </div>
  {/if}
  {#if !rowsOnly}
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
      <!-- The best thing this page can say, so it is said like it. -->
      <p class="flex items-center gap-2 text-h2" in:fade={arrival()}>
        <TONE_ICON.success class="h-5 w-5 shrink-0 text-success" aria-hidden="true" data-glyph="tick" /><span>Nothing needs you right now.</span>
      </p>
    {:else if list.pending && !list.rows.length}
      <p class="text-body text-muted-foreground">Checking what needs you…</p>
    {/if}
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
  title={`Deny ${denying?.name}?`}
  description="It gets no sign-ins now and has to ask again."
  confirmLabel={ACCESS_DENY_LABEL}
  busyLabel="Denying…"
  destructive
  busy={deny.isPending}
  error={denyError}
  onConfirm={confirmDeny}
/>
