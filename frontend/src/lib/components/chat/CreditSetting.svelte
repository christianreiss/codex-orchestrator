<script lang="ts">
  /** For `settings.manage`: whether the monthly API credit answers before the subscription does, and what each key has left. */
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { StateBlock } from "#lib/components/page/index.ts";
  import CreditCell from "#lib/components/provider-keys/CreditCell.svelte";
  import { tryOrder } from "#lib/components/provider-keys/provider-key-model.ts";
  import { chatApi, chatKeys } from "#lib/api/chat.ts";
  import { providerKeysApi, providerKeysQueryKey } from "#lib/api/provider-keys.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { chatUi } from "./state.svelte.ts";
  import { creditText } from "./text.ts";

  const qc = useQueryClient();
  const manage = $derived($authStore.can("settings.manage"));
  const module = createQuery(() => ({ queryKey: chatKeys.module, queryFn: chatApi.module, enabled: chatUi.memory && manage, retry: false }));
  const credited = $derived(Boolean(module.data) && module.data!.credit_state !== "none");
  const list = createQuery(() => ({ queryKey: providerKeysQueryKey, queryFn: providerKeysApi.list, enabled: chatUi.memory && manage && credited, retry: false }));
  /** In the order the chat asks them. */
  const keys = $derived.by(() => {
    const anthropic = list.data?.providers.find((one) => one.provider === "anthropic");
    return anthropic ? tryOrder(list.data!.keys.filter((key) => key.provider === "anthropic"), anthropic).filter((key) => key.credit) : [];
  });

  let saving = $state(false);
  let failure = $state<{ wanted: boolean; text: string } | null>(null);
  async function set(credit: boolean) {
    saving = true;
    failure = null;
    try {
      qc.setQueryData(chatKeys.module, await chatApi.setModule({ enabled: module.data!.enabled, credit }));
      await qc.invalidateQueries({ queryKey: chatKeys.status });
    } catch (cause) {
      failure = { wanted: credit, text: `Not saved: ${cause instanceof Error ? cause.message : "the server refused"}` };
    }
    saving = false;
  }
</script>

{#if manage && module.data && !(credited && list.isPending)}
  <section class="mt-6 space-y-2" aria-labelledby="chat-credit-title">
    <h3 id="chat-credit-title" class="text-h2">API credit</h3>
    <div class="flex items-center justify-between gap-3">
      <label class="text-body" for="chat-credit">Use API credit first</label>
      <Switch id="chat-credit" aria-describedby="chat-credit-state" disabled={saving} bind:checked={() => module.data!.credit, (next) => void set(next)} />
    </div>
    <p id="chat-credit-state" class="text-body-sm text-muted-foreground">{creditText(module.data, keys.length)}</p>
    {#if failure}
      <div class="flex items-center justify-between gap-3">
        <p class="text-body-sm text-destructive" role="alert">{failure.text}</p>
        <Button variant="outline" size="sm" class="pointer-coarse:min-h-11" onclick={() => void set(failure!.wanted)}>Try again</Button>
      </div>
    {/if}
    {#if keys.length}
      <ul class="space-y-3 pt-1" aria-label="Keys with a monthly credit">
        {#each keys as key (key.id)}
          <li class="space-y-1">
            <p class="truncate text-body" title={key.label}>{key.label}</p>
            <CreditCell credit={key.credit!} keyName={key.label} calm />
          </li>
        {/each}
      </ul>
    {:else if list.isError}
      <StateBlock state="error" message="Could not load the keys" cause={list.error} onRetry={() => void list.refetch()} />
    {/if}
  </section>
{/if}
