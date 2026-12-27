<script lang="ts">
  /** The tab row of an area with more than one page ("Projects", "Questions", "Changelog"), drawn by PageShell from the route registry. */
  import { createQuery } from "@tanstack/svelte-query";
  import { resolve } from "$app/paths";
  import { inboxQueryOptions } from "#lib/api/board.ts";
  import { waitingBadge } from "#lib/components/board/board-model.ts";
  import type { NavItem } from "#lib/nav.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import TabNav from "./TabNav.svelte";

  let { tabs }: { tabs: NavItem[] } = $props();

  // The count of the Projects entry in the sidebar, on the tab where it is answered; the same shared read.
  const canAnswer = $derived($authStore.can("projects.read") && $authStore.can("projects.participate") && tabs.some((tab) => tab.id === "project-questions"));
  const inbox = createQuery(() => inboxQueryOptions(canAnswer));
  const waiting = $derived(canAnswer ? (waitingBadge(inbox.data, inbox.isError) ?? 0) : 0);
  const items = $derived(tabs.map((tab) => ({
    href: resolve(tab.route.slice(1)),
    label: tab.label,
    ...(tab.id === "project-questions" && waiting ? { badge: waiting, badgeVariant: "attention" as const, badgeLabel: waiting === 1 ? "1 question waits for your answer" : `${waiting} questions wait for your answer` } : {}),
  })));
</script>

<TabNav {items} aria-label="{tabs[0]!.label} pages" />
