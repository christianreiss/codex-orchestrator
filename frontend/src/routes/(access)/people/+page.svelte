<script lang="ts">
  import { PageShell } from "#lib/components/page/index.ts";
  import PeopleSection from "#lib/components/users/PeopleSection.svelte";
  import RoleMatrix from "#lib/components/users/RoleMatrix.svelte";
  import WipeUsers from "#lib/components/users/WipeUsers.svelte";
</script>

<PageShell title="People" description="Who can sign in to this console: accounts, their role and whether they are active. What each role may do is further down.">
  <div class="space-y-8">
    <PeopleSection />
    <RoleMatrix />
    <WipeUsers />
  </div>
</PageShell>
