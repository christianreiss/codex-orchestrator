<script lang="ts">
  /**
   * The banked resets of a Claude account, in its sheet. One item per group of grants that read the
   * same: what it is, when it expires, and the server's verdict in a word with the recommended hours.
   * Only a verdict that acts is amber; an unneeded reset lapses harmlessly (D-11). What a kind clears,
   * each grant's title and end and the server's own sentence are the item's tooltip. An account that
   * lists nothing says why (unknown is never none, INT-6).
   */
  import { InfoTip } from "#lib/components/ui/tooltip/index.ts";
  import Timestamp from "#lib/components/page/Timestamp.svelte";
  import type { ProviderAccount } from "#lib/api/accounts.ts";
  import { formatDateTime, formatRange } from "#lib/utils/format.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { bankedEmpty, bankedGroups, bankedStaleRead, bankedVerdict, corridorTrack, kindDetail, kindName } from "./account-state";

  type Props = { account: ProviderAccount; accountName: string };
  let { account, accountName }: Props = $props();

  const banked = $derived(account.banked_resets ?? null);
  const empty = $derived(bankedEmpty(account));
  const staleRead = $derived(bankedStaleRead(banked));
  const items = $derived(
    bankedGroups(banked).map((group) => {
      const first = group.grants[0]!;
      const verdict = bankedVerdict({ kind: group.kind, state: group.state, use_requires_limit: first.use_requires_limit, percent_used: first.percent_used, advice: group.advice });
      const text = group.advice?.text ?? "";
      // The server's sentence is shown only where no figure says why; it is always in the tooltip.
      const sentence = verdict.reason || verdict.corridor || verdict.best || text.replace(/\.$/, "").toLowerCase() === verdict.word.toLowerCase() ? "" : text;
      return {
        group, verdict, sentence,
        track: corridorTrack(verdict.corridor, group.endsAt),
        opens: verdict.corridor && Date.parse(verdict.corridor.from) > Date.now() + 60_000 ? verdict.corridor.from : null,
        partial: group.total > group.count ? `${group.count} of ${group.total} left` : "",
      };
    }),
  );
</script>

{#snippet span(range: { from: string; until: string })}
  <!-- A span of hours, not one moment: HTML's <time> has no value for it, so both exact ends are the title. -->
  <span class="tabular-nums" title={`${formatDateTime(range.from)} to ${formatDateTime(range.until)}`} data-testid="banked-span" data-from={range.from} data-until={range.until}>{formatRange(range.from, range.until)}</span>
{/snippet}

<div class="space-y-3 text-body-sm" data-testid="account-banked-detail">
  {#if items.length}
    <ul class="divide-y border-y">
      {#each items as item (item.group.key)}
        <li class="py-2.5" data-testid="banked-group" data-state={item.group.state} data-kind={item.group.kind} data-advice={item.group.advice?.state}>
          <div class="flex flex-wrap items-baseline justify-between gap-x-4">
            <InfoTip label={`${item.group.count} × ${kindName(item.group.kind)} on ${accountName}: details`} class="text-body font-medium">
              <span><span class="tabular-nums">{item.group.count}</span> × {kindName(item.group.kind)}</span>
              {#snippet content()}
                <div class="grid gap-1.5 whitespace-normal text-body-sm" data-testid="banked-tip">
                  <p>{kindName(item.group.kind)}: {kindDetail(item.group.kind)}.</p>
                  <ul class="grid gap-1">
                    {#each item.group.grants as grant (grant.grant_key)}
                      <li>
                        “{grant.label}”
                        <span class="block text-muted-foreground">
                          {#if grant.resets_total > 1}{grant.resets_left} of {grant.resets_total} left{" · "}{/if}{#if grant.state === "pending" && grant.starts_at}starts <Timestamp value={grant.starts_at} absolute />{" · "}{/if}{#if grant.ends_at}expires <Timestamp value={grant.ends_at} absolute />{:else}no end reported{/if}
                        </span>
                      </li>
                    {/each}
                  </ul>
                  {#if item.group.advice?.text}<p class="text-muted-foreground">{item.group.advice.text}</p>{/if}
                </div>
              {/snippet}
            </InfoTip>
            <p class="whitespace-nowrap text-muted-foreground">{#if item.group.endsAt}Expires <Timestamp value={item.group.endsAt} compact />{:else}No end reported{/if}</p>
          </div>
          <p data-testid="banked-advice">
            <span class={cn(item.verdict.act && "font-medium text-warning")}>{item.verdict.word}</span>{#if item.verdict.corridor}{" "}{#if item.verdict.word === "Use now"}until <Timestamp value={item.verdict.corridor.until} compact />{:else}{@render span(item.verdict.corridor)}{/if}{/if}
            <span class="text-muted-foreground [&>.part]:before:content-['·_']">
              {#if item.opens}<span class="part">opens <Timestamp value={item.opens} compact /></span>{/if}
              {#if item.group.state === "pending" && item.group.startsAt}<span class="part">starts <Timestamp value={item.group.startsAt} compact /></span>{/if}
              {#if item.verdict.reason}<span class="part">{item.verdict.reason}</span>{/if}
              {#if item.verdict.best}<span class="part">would give back the most {@render span(item.verdict.best)}</span>{/if}
              {#if item.sentence}<span class="part">{item.sentence}</span>{/if}
            </span>
          </p>
          <p class="text-caption text-muted-foreground">{item.partial ? `${item.partial} · ` : ""}{item.group.labels.join(" · ")}</p>
          {#if item.track && item.track.width < 99}
            <!-- Now on the left, the item's end on the right; the hours above say the same in words. -->
            <span class="mt-1.5 flex items-center gap-2 text-caption text-muted-foreground" aria-hidden="true" data-testid="banked-track">
              now
              <span class="relative h-1.5 flex-1 overflow-hidden rounded-full bg-muted-foreground/15">
                <span class="absolute inset-y-0 min-w-1 rounded-full bg-primary" style="left: {item.track.left}%; width: {item.track.width}%"></span>
              </span>
              expiry
            </span>
          {/if}
        </li>
      {/each}
    </ul>
  {:else}
    <p><span data-testid="banked-empty">{empty.text}</span>{#if empty.hint}<span class="text-muted-foreground">{" · "}{empty.hint}</span>{/if}</p>
  {/if}
  {#if banked?.likely_new_grant}
    <p class="text-muted-foreground" data-testid="banked-likely">Likely also holds “{banked.likely_new_grant.label}”: another account received it after this one was last checked.</p>
  {/if}
  {#if banked?.checked_at}
    <p class="text-caption text-muted-foreground" data-testid="banked-meta">
      {#if staleRead}Listed <Timestamp value={staleRead.listedAt} compact />; the last check <Timestamp value={banked.checked_at} compact /> could not read them ({staleRead.reason}){:else}Checked <Timestamp value={banked.checked_at} compact />{banked.source === "server_read" ? " by the server" : ""}{/if}{#if banked.used}{" · "}{banked.used} used{/if}{#if items.length}{" · "}Spend one on claude.ai (Settings → Usage) or with /limit-reset in Claude Code{/if}
    </p>
  {/if}
</div>
