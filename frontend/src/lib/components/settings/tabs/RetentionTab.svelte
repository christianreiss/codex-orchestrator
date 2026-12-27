<script lang="ts">
  import { createQuery } from "@tanstack/svelte-query";
  import { ReadGate } from "#lib/components/page/index.ts";
  import SessionHousekeeping, { housekeepingRead } from "#lib/components/policies/SessionHousekeeping.svelte";
  import ServerRetention, { serverRetentionRead } from "#lib/components/policies/ServerRetention.svelte";

  const sessions = createQuery(() => housekeepingRead);
  const history = createQuery(() => serverRetentionRead);
</script>

<ReadGate what="these settings" reads={[sessions, history]}>
  <SessionHousekeeping />
  <ServerRetention />
</ReadGate>
