<script lang="ts">
  /** The one tab level on a project page: Board, Documents, Reports, Changelog, Design review. The raw event stream is in the project's More menu, and a tab only while it is open. */
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import { createQuery } from "@tanstack/svelte-query";
  import TabNav from "#lib/components/layout/TabNav.svelte";
  import { projectInboxOptions } from "#lib/api/board.ts";
  import { waitingBadge } from "#lib/components/board/board-model.ts";
  import { authStore } from "#lib/stores/auth.ts";

  type Props = {
    slug: string;
    /** Open reports; a tab shows its count only when it is above zero. Documents carry none: a total nobody acts on reads as work waiting. */
    counts?: { reports?: number };
  };
  let { slug, counts }: Props = $props();

  // The Board tab counts what waits on this operator in this project: questions and decisions for them (C1).
  const canAnswer = $derived($authStore.can("projects.participate"));
  const inbox = createQuery(() => projectInboxOptions(slug, canAnswer));
  const waiting = $derived(canAnswer ? waitingBadge(inbox.data, inbox.isError) : undefined);

  const root = $derived(resolve(`projects/${encodeURIComponent(slug)}`));
  const badge = (n: number | undefined) => (n && n > 0 ? n : undefined);
  const items = $derived([
    {
      label: "Board",
      href: `${root}/board`,
      badge: waiting,
      badgeVariant: "attention" as const,
      badgeLabel: waiting ? `${waiting} ${waiting === 1 ? "question waits" : "questions wait"} for your answer` : undefined,
    },
    { label: "Documents", href: `${root}/documents` },
    { label: "Reports", href: `${root}/reports`, badge: badge(counts?.reports) },
    { label: "Changelog", href: `${root}/changelog` },
    { label: "Design review", href: `${root}/slop` },
    ...(page.url.pathname === `${root}/activity` ? [{ label: "Event log", href: `${root}/activity` }] : []),
  ]);
</script>

<TabNav {items} aria-label="Project sections" />
