<script lang="ts">
  /**
   * The Projects hub's call to action in the rail: board questions and decision
   * points waiting for the signed-in operator's answer (the board inbox's
   * `counts.waiting_for_you`, the count of the Overview's Needs-you row). It reads
   * the inbox under the key the Overview and the Questions page use, so it adds
   * no polling. Hidden at zero, without `projects.participate`, while the read
   * is pending or failed (never "0"), and with the board switched off.
   * `rail` sits after the hub label (a dot when the rail is collapsed); `tab`
   * is the phone tab bar's count on the icon, its words in the link name.
   */
  import { createQuery } from "@tanstack/svelte-query";
  import { inboxQueryOptions } from "#lib/api/board.ts";
  import { waitingBadge } from "#lib/components/board/board-model.ts";
  import { authStore } from "#lib/stores/auth.ts";

  let { variant = "rail" }: { variant?: "rail" | "tab" } = $props();

  const auth = $derived($authStore);
  const canRead = $derived(auth.authenticated && auth.can("projects.read") && auth.can("projects.participate"));
  const inbox = createQuery(() => inboxQueryOptions(canRead));
  const count = $derived(canRead ? (waitingBadge(inbox.data, inbox.isError) ?? 0) : 0);
  const label = $derived(count === 1 ? "1 question waits for your answer" : `${count} questions wait for your answer`);
</script>

{#if count > 0 && variant === "tab"}
  <span class="sr-only">({label})</span>
  <span class="absolute left-1/2 top-1 ml-1.5 grid h-4 min-w-4 place-items-center rounded-full bg-warning px-1 text-overline tabular-nums text-warning-foreground ring-2 ring-card @max-[19.5rem]:hidden" aria-hidden="true" data-testid="projects-tab-badge">{count > 99 ? "99+" : count}</span>
  <span class="absolute left-1/2 top-[6px] ml-[6px] hidden h-[10px] w-[10px] rounded-full bg-warning ring-2 ring-card @max-[19.5rem]:block" aria-hidden="true"></span>
{:else if count > 0}
  <span class="sr-only">({label})</span>
  <span class="ml-auto grid h-5 min-w-5 shrink-0 place-items-center rounded-full bg-warning px-1.5 text-caption tabular-nums text-warning-foreground md:max-lg:hidden" aria-hidden="true" data-testid="projects-nav-badge">{count}</span>
  <span class="absolute right-1 top-1 hidden h-2 w-2 rounded-full bg-warning md:max-lg:block" aria-hidden="true"></span>
{/if}
