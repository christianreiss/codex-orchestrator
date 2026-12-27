<script lang="ts">
  /** The picture of a room, by its kind: where agents have a face, a room has a sign on a square. */
  import HashIcon from "@lucide/svelte/icons/hash";
  import MegaphoneIcon from "@lucide/svelte/icons/megaphone";
  import MessagesSquareIcon from "@lucide/svelte/icons/messages-square";
  import ServerIcon from "@lucide/svelte/icons/server";
  import UsersIcon from "@lucide/svelte/icons/users";
  import type { ChatRoom } from "#lib/api/roomChats.ts";
  import { cn } from "#lib/utils/cn.ts";
  let { room, class: className }: { room?: Pick<ChatRoom, "kind" | "builtin">; class?: string } = $props();
  const Icon = $derived(room?.builtin === "all" ? MegaphoneIcon : room?.kind === "conference" ? MessagesSquareIcon : room?.kind === "group" ? UsersIcon : room?.kind === "host" ? ServerIcon : HashIcon);
</script>

<span class={cn("grid h-9 w-9 shrink-0 place-content-center rounded-md bg-secondary text-muted-foreground", className)} aria-hidden="true"><Icon class="h-4 w-4" /></span>
