<script lang="ts">
  /** You: who is signed in, how you sign in, how the console looks, and the devices that use your account. */
  import { createQuery } from "@tanstack/svelte-query";
  import { accountKeys, listPasskeys } from "#lib/api/account.ts";
  import type { Passkey } from "#lib/api/types.ts";
  import DeviceList from "#lib/components/account/DeviceList.svelte";
  import PasskeyList from "#lib/components/account/PasskeyList.svelte";
  import PasswordForm, { emptyPassword } from "#lib/components/account/PasswordForm.svelte";
  import ProfileSection from "#lib/components/account/ProfileSection.svelte";
  import ThemePicker from "#lib/components/account/ThemePicker.svelte";
  import { DraftGuard, PageShell, SettingsGroup, SettingsRow } from "#lib/components/page/index.ts";
  import { followHash } from "#lib/utils/follow-hash.svelte.ts";

  // The server refuses password sign-in while the account has a passkey (D-4), so the row says it.
  const passkeys = createQuery<Passkey[]>(() => ({ queryKey: accountKeys.passkeys, queryFn: () => listPasskeys() }));
  const passwordOff = $derived((passkeys.data?.length ?? 0) > 0);

  let password = $state(emptyPassword());
  const passwordDirty = $derived(Object.values(password).some(Boolean));

  followHash(async () => {});
</script>

<DraftGuard dirty={passwordDirty} preserveOnSamePath />
<PageShell title="My account" width="narrow">
  <div class="space-y-9">
    <ProfileSection />
    <div id="security" class="scroll-mt-20 space-y-3">
      <PasskeyList />
      <SettingsGroup title="Password" hideTitle>
        <SettingsRow id="password" label="Password" value={passkeys.data ? (passwordOff ? "Off" : "Set") : ""} dirty={passwordDirty}>
          {#snippet note()}{#if passwordOff}<p class="text-body-sm text-muted-foreground" data-testid="password-off-note">Your passkeys replace it. It works again once you have none.</p>{/if}{/snippet}
          <PasswordForm bind:draft={password} />
        </SettingsRow>
      </SettingsGroup>
    </div>
    <ThemePicker />
    <DeviceList />
  </div>
</PageShell>
