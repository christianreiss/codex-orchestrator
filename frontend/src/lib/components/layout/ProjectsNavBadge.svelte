<script lang="ts">
  /**
   * The Projects entry's call to action: board questions and decision points waiting for the
   * signed-in operator's answer (the board inbox's `counts.waiting_for_you`, the count of the
   * Overview's Needs-you row). It reads the inbox under the key the Overview and the Questions page
   * use, so it adds no polling. Zero without `projects.participate`, while the read is pending or
   * failed (never "0"), and with the board switched off.
   */
  import { createQuery } from "@tanstack/svelte-query";
  import { inboxQueryOptions } from "#lib/api/board.ts";
  import { waitingBadge } from "#lib/components/board/board-model.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import NavCount from "./NavCount.svelte";

  let { variant = "rail" }: { variant?: "rail" | "tab" } = $props();

  const auth = $derived($authStore);
  const canRead = $derived(auth.authenticated && auth.can("projects.read") && auth.can("projects.participate"));
  const inbox = createQuery(() => inboxQueryOptions(canRead));
  const count = $derived(canRead ? (waitingBadge(inbox.data, inbox.isError) ?? 0) : 0);
</script>

<NavCount {count} {variant} testId="projects" label={count === 1 ? "1 question waits for your answer" : `${count} questions wait for your answer`} />
