<script lang="ts">
  /** The one control row of Messaging: a search in every section, and behind Filter what conversations and deliveries can narrow. */
  import type { Snippet } from "svelte";
  import { FilterMenu, FilterOptions, Toolbar } from "#lib/components/page/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { CONVERSATION_STATES, type MessagingFilters } from "./messaging-filters.svelte";
  import { DELIVERY_FILTERS } from "./messaging-words";

  let { model, count, actions }: { model: MessagingFilters; count?: string; actions?: Snippet } = $props();
  const placeholder = $derived(model.view === "groups" ? "Search groups, agents" : model.view === "addresses" ? "Search agents, hosts" : "Search agents");
</script>

<Toolbar bind:search={model.search} searchPlaceholder={placeholder} {count} {actions}>
  {#snippet filters()}
    {#if model.view === "conversations" || model.view === "deliveries"}
      <FilterMenu active={model.active} onClear={() => model.clear()}>
        {#if model.view === "conversations"}
          <FilterOptions label="State" options={CONVERSATION_STATES} value={model.conversationState} onChange={(value) => (model.conversationState = value)} />
        {:else}
          <FormField id="delivery-state" label="State">{#snippet children()}<SimpleSelect id="delivery-state" aria-label="State" options={DELIVERY_FILTERS} value={model.delivery} onValueChange={(value) => (model.delivery = value)} />{/snippet}</FormField>
          <FormField id="conversation-id" label="Conversation id" error={model.conversationIdValid ? undefined : "Enter a complete conversation id."}>
            {#snippet children({ describedBy, invalid })}<Input id="conversation-id" class="font-mono" bind:value={model.conversationId} aria-describedby={describedBy} aria-invalid={invalid} autocomplete="off" spellcheck={false} />{/snippet}
          </FormField>
        {/if}
        <label class="flex min-h-8 cursor-pointer items-center justify-between gap-3 text-body pointer-coarse:min-h-11" for="service-messages">Messages of the server<Switch id="service-messages" bind:checked={() => model.includeService, (next) => (model.includeService = next)} /></label>
      </FilterMenu>
    {/if}
  {/snippet}
</Toolbar>
