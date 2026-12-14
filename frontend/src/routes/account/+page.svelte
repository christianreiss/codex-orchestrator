<script lang="ts">
  import { tick } from "svelte";
  import { goto } from "$app/navigation";
  import { page } from "$app/state";
  import { PageShell, Section } from "#lib/components/page/index.ts";
  import * as Tabs from "#lib/components/ui/tabs/index.ts";
  import ProfileSection from "#lib/components/account/ProfileSection.svelte";
  import PasswordForm from "#lib/components/account/PasswordForm.svelte";
  import PasskeyList from "#lib/components/account/PasskeyList.svelte";
  import ThemePicker from "#lib/components/account/ThemePicker.svelte";
  import DeviceList from "#lib/components/account/DeviceList.svelte";
  import { createQuery } from "@tanstack/svelte-query";
  import { accountKeys, listPasskeys } from "#lib/api/account.ts";
  import type { Passkey } from "#lib/api/types.ts";

  // The server refuses password sign-in while the account has a passkey (D-4); say so beside the password form.
  const passkeys = createQuery<Passkey[]>(() => ({ queryKey: accountKeys.passkeys, queryFn: () => listPasskeys() }));
  const passwordOff = $derived((passkeys.data?.length ?? 0) > 0);

  const tabs = [
    { value: "profile", label: "Profile" },
    { value: "security", label: "Security" },
    { value: "appearance", label: "Appearance" },
    { value: "devices", label: "Devices" },
  ];
  const current = $derived(tabs.find((tab) => `#${tab.value}` === page.url.hash)?.value ?? "profile");
  let tabScroller = $state<HTMLDivElement>();
  $effect(() => {
    void current;
    const scroller = tabScroller;
    if (!scroller) return;
    let canceled = false;
    const revealSelected = () => {
      if (!canceled) scroller.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
    };
    // Font loading and viewport changes can resize the row after navigation.
    const observer = new ResizeObserver(revealSelected);
    observer.observe(scroller);
    if (scroller.firstElementChild) observer.observe(scroller.firstElementChild);
    void tick().then(revealSelected);
    return () => { canceled = true; observer.disconnect(); };
  });
  function selectTab(value: string) {
    if (value === current || !tabs.some((tab) => tab.value === value)) return;
    void goto(`${page.url.pathname}${page.url.search}#${value}`, { reset: false });
  }
</script>

<svelte:head><title>Account · Orchestrator</title></svelte:head>

<PageShell title="Account" description="Your profile, sign-in security, appearance and paired devices." width="narrow">
  <Tabs.Root value={current} onValueChange={selectTab} class="space-y-6">
    <div bind:this={tabScroller} class="max-w-full overflow-x-auto p-1 -m-1">
      <Tabs.List aria-label="Account settings" class="w-max justify-start">
        {#each tabs as tab (tab.value)}
          <Tabs.Trigger value={tab.value} class="min-h-11 shrink-0 px-4">{tab.label}</Tabs.Trigger>
        {/each}
      </Tabs.List>
    </div>

    <!-- Keep drafts mounted across tab changes; inactive panels are hidden and inert. -->
    <Tabs.Content value="profile" class={current !== "profile" ? "hidden" : ""} inert={current !== "profile"}>
      <Section id="profile" title="Profile"><ProfileSection /></Section>
    </Tabs.Content>
    <Tabs.Content value="security" class={current !== "security" ? "hidden" : ""} inert={current !== "security"}>
      <Section id="security" title="Security" description="Manage how you sign in to this console.">
        <div class="space-y-8">
          <div class="border-b pb-5">
            <h3 class="mb-2 text-body font-medium">Passkeys</h3>
            <PasskeyList />
          </div>
          <div>
            {#if passwordOff}
              <p class="mb-1 max-w-xl text-body-sm text-muted-foreground" data-testid="password-off-note">Password sign-in is off while you have a passkey. Removing your last passkey turns it back on.</p>
            {/if}
            <details class="group">
              <summary class="min-h-11 cursor-pointer content-center rounded-sm text-body font-medium focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-ring">Change password</summary>
              <div class="pt-4"><PasswordForm /></div>
            </details>
          </div>
        </div>
      </Section>
    </Tabs.Content>
    <Tabs.Content value="appearance" class={current !== "appearance" ? "hidden" : ""} inert={current !== "appearance"}>
      <Section id="appearance" title="Appearance" description="Choose how the console looks on your devices."><ThemePicker /></Section>
    </Tabs.Content>
    <Tabs.Content value="devices" class={current !== "devices" ? "hidden" : ""} inert={current !== "devices"}>
      <Section id="devices" title="Companion devices"><DeviceList /></Section>
    </Tabs.Content>
  </Tabs.Root>
</PageShell>
