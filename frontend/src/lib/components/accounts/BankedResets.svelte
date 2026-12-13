<script lang="ts">
  /**
   * The Banked resets block of a Claude account's detail row. One item per group of grants that read
   * the same ("3 × Fable reset"): what it is, the server's verdict as a word ("Use", "Keep") with the
   * recommended hours, and when it expires. A weekly or full reset's corridor is also drawn on a line
   * from now to the item's end; the hours beside it say the same, so the line is decoration to
   * assistive technology. What a kind clears, each grant's title and end, and the server's own
   * sentence sit in the item's tooltip. An account that lists nothing says why in two or three words
   * (unknown is never none, INT-6).
   */
  import { InfoTip } from "#lib/components/ui/tooltip/index.ts";
  import Timestamp from "#lib/components/page/Timestamp.svelte";
  import type { ProviderAccount } from "#lib/api/accounts.ts";
  import { formatDateTime, formatRange } from "#lib/utils/format.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { BANKED_EXPIRY_WARN_MS, bankedEmpty, bankedGroups, bankedStaleRead, bankedVerdict, corridorTrack, kindDetail, kindName } from "./account-state";

  type Props = { account: ProviderAccount; accountName: string };
  let { account, accountName }: Props = $props();

  const banked = $derived(account.banked_resets ?? null);
  const empty = $derived(bankedEmpty(account));
  const staleRead = $derived(bankedStaleRead(banked));
  const items = $derived(
    bankedGroups(banked).map((group) => {
      const first = group.grants[0]!;
      const verdict = bankedVerdict({ kind: group.kind, state: group.state, use_requires_limit: first.use_requires_limit, percent_used: first.percent_used, advice: group.advice });
      const end = group.endsAt ? Date.parse(group.endsAt) : NaN;
      const text = group.advice?.text ?? "";
      // The server's sentence is shown only where no figure says why; it is always in the tooltip.
      const sentence = verdict.reason || verdict.corridor || verdict.best || text.replace(/\.$/, "").toLowerCase() === verdict.word.toLowerCase() ? "" : text;
      return {
        group, verdict, sentence,
        track: corridorTrack(verdict.corridor, group.endsAt),
        opens: verdict.corridor && Date.parse(verdict.corridor.from) > Date.now() + 60_000 ? verdict.corridor.from : null,
        soon: Number.isFinite(end) && end - Date.now() <= BANKED_EXPIRY_WARN_MS,
        partial: group.total > group.count ? `${group.count} of ${group.total} left` : "",
      };
    }),
  );
</script>

{#snippet span(range: { from: string; until: string })}
  <!-- A span of hours, not one moment: HTML's <time> has no value for it, so both exact ends are the title. -->
  <span class="tabular-nums" title={`${formatDateTime(range.from)} to ${formatDateTime(range.until)}`} data-testid="banked-span" data-from={range.from} data-until={range.until}>{formatRange(range.from, range.until)}</span>
{/snippet}

<div class="banked grid gap-2" data-testid="account-banked-detail">
  {#if items.length}
    <ul class="banked-list grid max-w-4xl gap-y-3">
      {#each items as item (item.group.key)}
        <li
          class="banked-item grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-6 gap-y-0.5"
          data-testid="banked-group"
          data-state={item.group.state}
          data-kind={item.group.kind}
          data-advice={item.group.advice?.state}
        >
          <div class="banked-name min-w-0">
            <InfoTip label={`${item.group.count} × ${kindName(item.group.kind)} on ${accountName}: details`}>
              <span class="font-medium"><span class="tabular-nums">{item.group.count}</span> × {kindName(item.group.kind)}</span>
              {#snippet content()}
                <div class="grid gap-1.5 whitespace-normal" data-testid="banked-tip">
                  <p>{kindName(item.group.kind)}: {kindDetail(item.group.kind)}.</p>
                  <ul class="grid gap-1">
                    {#each item.group.grants as grant (grant.grant_key)}
                      <li>
                        “{grant.label}”
                        <span class="block text-muted-foreground">
                          {#if grant.resets_total > 1}{grant.resets_left} of {grant.resets_total} left · {/if}{#if grant.state === "pending" && grant.starts_at}starts <Timestamp value={grant.starts_at} absolute /> · {/if}{#if grant.ends_at}expires <Timestamp value={grant.ends_at} absolute />{:else}no end reported{/if}
                        </span>
                      </li>
                    {/each}
                  </ul>
                  {#if item.group.advice?.text}<p class="text-muted-foreground">{item.group.advice.text}</p>{/if}
                </div>
              {/snippet}
            </InfoTip>
          </div>
          <p class="banked-expiry whitespace-nowrap text-right">
            {#if item.group.endsAt}<span class="text-muted-foreground">Expires</span> <Timestamp value={item.group.endsAt} compact class={cn(item.soon && "text-warning")} />{:else}<span class="text-muted-foreground">No end reported</span>{/if}
          </p>
          <p class="banked-titles col-span-2 min-w-0 text-caption text-muted-foreground" title={item.group.labels.join(" · ")}>{item.partial ? `${item.partial} · ` : ""}{item.group.labels.join(" · ")}</p>
          <div class="banked-verdict col-span-2 min-w-0" data-testid="banked-advice">
            <p>
              <span class={cn(item.verdict.act && "font-medium")}>{item.verdict.word}</span>{#if item.verdict.corridor}{" "}{#if item.verdict.word === "Use now"}<span class="text-muted-foreground">until</span> <Timestamp value={item.verdict.corridor.until} compact />{:else}{@render span(item.verdict.corridor)}{/if}{/if}
            </p>
            {#if item.track || item.opens || item.verdict.reason || item.verdict.best || item.sentence || (item.group.state === "pending" && item.group.startsAt)}
              <p class="flex flex-wrap items-center gap-x-1.5 text-caption text-muted-foreground [&>.part:not(:last-child)]:after:ml-1.5 [&>.part:not(:last-child)]:after:content-['·']">
                {#if item.track}
                  <!-- Now on the left, the item's end on the right; the hours above say the same in words. -->
                  <span class="mr-1.5 inline-flex items-center gap-1.5" aria-hidden="true" data-testid="banked-track">
                    now
                    <span class="relative h-1.5 w-20 overflow-hidden rounded bg-muted-foreground/20">
                      <span class="absolute inset-y-0 min-w-0.5 rounded bg-primary" style="left: {item.track.left}%; width: {item.track.width}%"></span>
                    </span>
                    expiry
                  </span>
                {/if}
                {#if item.opens}<span class="part">opens <Timestamp value={item.opens} compact /></span>{/if}
                {#if item.group.state === "pending" && item.group.startsAt}<span class="part">starts <Timestamp value={item.group.startsAt} compact /></span>{/if}
                {#if item.verdict.reason}<span class="part">{item.verdict.reason}</span>{/if}
                {#if item.verdict.best}<span class="part">would give back the most {@render span(item.verdict.best)}</span>{/if}
                {#if item.sentence}<span class="part">{item.sentence}</span>{/if}
              </p>
            {/if}
          </div>
        </li>
      {/each}
    </ul>
  {:else}
    <p><span data-testid="banked-empty">{empty.text}</span>{#if empty.hint}<span class="text-muted-foreground">{" · "}{empty.hint}</span>{/if}</p>
  {/if}
  {#if banked?.likely_new_grant}
    <p class="max-w-4xl text-muted-foreground" data-testid="banked-likely">Likely also holds “{banked.likely_new_grant.label}”: another account received it after this one was last checked.</p>
  {/if}
  {#if banked?.checked_at}
    <p class="max-w-4xl text-caption text-muted-foreground" data-testid="banked-meta">
      {#if staleRead}Listed <Timestamp value={staleRead.listedAt} compact />; the last check <Timestamp value={banked.checked_at} compact /> could not read them ({staleRead.reason}){:else}Checked <Timestamp value={banked.checked_at} compact />{banked.source === "server_read" ? " by the server" : ""}{/if}{#if banked.used}{" · "}{banked.used} used{/if}{#if items.length}{" · "}Spend one on claude.ai (Settings → Usage) or with /limit-reset in Claude Code{/if}
    </p>
  {/if}
</div>

<style>
  /* The item's columns follow the room the detail row has, not the viewport: the row is as wide as the
     table's visible region, which the sidebar and the page inset take from. Narrow: name and expiry
     on one line, titles and verdict below. From 44rem: name | expiry | verdict on one shared grid. */
  .banked { container-type: inline-size; }
  @container (min-width: 44rem) {
    .banked-list { grid-template-columns: 14rem auto minmax(0, 1fr); column-gap: 1.5rem; }
    .banked-item { grid-column: span 3; grid-template-columns: subgrid; }
    .banked-name { grid-area: 1 / 1; }
    .banked-expiry { grid-area: 1 / 2; text-align: left; }
    .banked-titles { grid-area: 2 / 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .banked-verdict { grid-area: 1 / 3 / span 2; }
  }
</style>
