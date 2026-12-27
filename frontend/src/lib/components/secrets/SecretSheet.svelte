<script lang="ts">
  /** One credential: stores a new one or corrects what is known about it. Its value is only ever written here, never shown. */
  import { tick, untrack } from "svelte";
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import { agentUsage, secretQueryKeys, secretsApi } from "#lib/api/secrets.ts";
  import type { AdminSecret } from "#lib/api/types.ts";
  import { DraftGuard, Fact, Facts, MoreOptions, ReadOnly, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { readOnlyReason } from "#lib/auth/capabilities.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { askDiscard } from "#lib/utils/discard.svelte.ts";
  import { secretValue } from "./secret-value";

  type Props = { open: boolean; /** The credential to correct; none stores a new one. */ secret: AdminSecret | null; onReveal: (secret: AdminSecret) => void; onRevoke: (secret: AdminSecret) => void };
  let { open = $bindable(), secret, onReveal, onRevoke }: Props = $props();
  const qc = useQueryClient();
  const canManage = $derived($authStore.can("secrets.manage"));
  const canReveal = $derived($authStore.can("secrets.reveal"));

  const empty = { name: "", slug: "", description: "", value: "", tags: "" };
  let draft = $state({ ...empty });
  /** The slug follows the name until somebody writes one. */
  let ownSlug = $state(false);
  let baseline = $state("");
  let errors = $state<{ name?: string; slug?: string; value?: string }>({});
  const dirty = $derived(open && JSON.stringify(draft) !== baseline);

  // Seeded once per opening: neither a cancelled draft nor a refresh of the list may reach into the next one.
  $effect(() => {
    if (!open) return;
    untrack(() => {
      draft = secret ? { name: secret.name, slug: secret.slug, description: secret.description ?? "", value: "", tags: secret.tags.join(", ") } : { ...empty };
      baseline = JSON.stringify(draft);
      ownSlug = false;
      errors = {};
      save.reset();
    });
  });
  $effect(() => {
    if (!secret && !ownSlug) draft.slug = draft.name.trim().toLowerCase().replace(/[^a-z0-9._:-]+/g, "-").replace(/^[^a-z0-9]+|-+$/g, "").slice(0, 96);
  });

  const save = createMutation(() => ({
    mutationFn: () => {
      const value = secretValue(draft.value);
      const known = { name: draft.name.trim(), description: draft.description.trim() || null, tags: draft.tags.split(",").map((tag) => tag.trim()).filter(Boolean) };
      // An empty value on an existing entry means "leave the stored one alone", not "clear it".
      return secret ? secretsApi.update(secret.id, { ...known, ...(value ? { value } : {}) }) : secretsApi.create({ slug: draft.slug.trim().toLowerCase(), value, ...known });
    },
    meta: { inlineError: true },
    onSuccess: (data) => {
      const rotated = "rotated" in data && data.rotated;
      toast.success(secret ? "Secret saved" : "Secret created", { description: secret && !rotated ? undefined : secret ? "Agents get the new value on their next read." : `Agents read it with ${agentUsage(data.secret.slug)}.` });
      void qc.invalidateQueries({ queryKey: secretQueryKeys.list() });
      void qc.invalidateQueries({ queryKey: secretQueryKeys.state() });
      open = false;
    },
  }));

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (save.isPending) return;
    errors = {
      name: draft.name.trim() ? undefined : "Give it a name.",
      slug: secret || /^[a-z0-9][a-z0-9._:-]*$/i.test(draft.slug.trim()) ? undefined : "Use letters, digits, dots, hyphens, underscores or colons.",
      value: secret || secretValue(draft.value) ? undefined : "Paste the value.",
    };
    const first = (["name", "slug", "value"] as const).find((field) => errors[field]);
    if (!first) return save.mutate();
    await tick();
    document.getElementById(`secret-${first}`)?.focus();
  }

  async function requestOpen(next: boolean) {
    if (!next && (save.isPending || (dirty && !(await askDiscard(secret ? "Discard your changes to this secret?" : "Discard the new secret?"))))) return;
    open = next;
  }
</script>

<DraftGuard {dirty} />
<Sheet.Root bind:open={() => open, requestOpen}>
  <Sheet.Content side="right" focusSelf={!!secret} class="flex w-full flex-col sm:max-w-md">
    <Sheet.Header>
      <Sheet.Title class="[overflow-wrap:anywhere]">{secret?.name ?? "New secret"}</Sheet.Title>
      {#if secret}
        <Sheet.Description class="sr-only">A credential agents read over MCP</Sheet.Description>
        <div class="flex min-w-0 items-center gap-1 font-mono text-body-sm text-muted-foreground"><span class="min-w-0 [overflow-wrap:anywhere]">{secret.slug}</span><CopyButton value={secret.slug} subject="slug" variant="ghost" size="icon" class="h-7 w-7 shrink-0" toastMessage="Slug copied" /></div>
        <p class="text-body-sm text-muted-foreground">{secret.source_host_id === null ? "Only operators change it." : "An agent stored it and may change it."} Value from <Timestamp value={secret.last_rotated_at ?? secret.created_at} />.</p>
      {/if}
    </Sheet.Header>

    <form class="flex flex-1 flex-col" onsubmit={submit} novalidate>
      {#if secret && !canManage}
        <div class="space-y-3 pb-6">
          <ReadOnly needs="secrets.manage" />
          <Facts class="[&>div]:grid-cols-[5rem_minmax(0,1fr)]"><Fact label="Purpose" value={secret.description || "—"} /><Fact label="Tags" value={secret.tags.join(", ") || "—"} /></Facts>
        </div>
      {:else}
        <fieldset disabled={save.isPending} class="min-w-0 space-y-5 pb-6">
          <FormField id="secret-name" label="Name" error={errors.name}>
            {#snippet children(field)}<Input id="secret-name" bind:value={draft.name} placeholder="GitHub CI token" autocomplete="off" aria-describedby={field.describedBy} aria-invalid={field.invalid} />{/snippet}
          </FormField>
          {#if !secret}
            <FormField id="secret-slug" label="Slug" hint="Agents ask for it by this name. It cannot be changed later." error={errors.slug}>
              {#snippet children(field)}<Input id="secret-slug" class="font-mono" bind:value={() => draft.slug, (slug) => { draft.slug = slug; ownSlug = true; }} placeholder="github-ci-token" autocomplete="off" autocapitalize="off" spellcheck={false} aria-describedby={field.describedBy} aria-invalid={field.invalid} />{/snippet}
            </FormField>
          {/if}
          <!-- No password field: it would drop the line breaks of a key file. -->
          <FormField id="secret-value" label="Value" hint={secret ? "Leave it empty to keep the stored one." : "Stored encrypted. Agents read it over MCP; no host keeps a copy."} error={errors.value}>
            {#snippet children(field)}<Textarea id="secret-value" rows={1} class="field-sizing-content max-h-40 min-h-9 resize-none py-1.5 [-webkit-text-security:disc] placeholder:[-webkit-text-security:none] pointer-coarse:min-h-11" bind:value={draft.value} autocomplete="off" autocapitalize="off" spellcheck={false} placeholder={secret ? "Stored" : undefined} aria-describedby={field.describedBy} aria-invalid={field.invalid} />{/snippet}
          </FormField>
          <FormField id="secret-description" label="Purpose" hint="Agents decide by this line whether it is the one they need.">
            {#snippet children(field)}<Textarea id="secret-description" class="text-body" rows={3} bind:value={draft.description} placeholder="Which system it opens, and when to use it." aria-describedby={field.describedBy} />{/snippet}
          </FormField>
          {#snippet tags()}<FormField id="secret-tags" label="Tags" hint="Separated by commas.">{#snippet children(field)}<Input id="secret-tags" bind:value={draft.tags} autocomplete="off" aria-describedby={field.describedBy} />{/snippet}</FormField>{/snippet}
          {#if secret}{@render tags()}{:else}<MoreOptions>{@render tags()}</MoreOptions>{/if}
        </fieldset>
      {/if}
      {#if secret}
        <div class="mb-6"><Button variant="outline" size="sm" disabled={!canReveal} title={canReveal ? undefined : readOnlyReason("secrets.reveal")} onclick={() => onReveal(secret)}>Reveal value</Button></div>
      {/if}
      <Sheet.Footer>
        {#if save.error}<p role="alert" class="basis-full text-body-sm text-destructive [overflow-wrap:anywhere]">{save.error.message}</p>{/if}
        {#if secret && canManage}<Button variant="ghost" class="-ml-3 mr-auto hover:text-destructive" disabled={save.isPending} onclick={() => onRevoke(secret)}><Trash2 class="h-4 w-4" aria-hidden="true" />Revoke secret</Button>{/if}
        <Button type="button" variant="outline" disabled={save.isPending} onclick={() => requestOpen(false)}>{canManage ? "Cancel" : "Close"}</Button>
        {#if canManage}<Button type="submit" disabled={save.isPending}>{save.isPending ? "Saving…" : secret ? "Save secret" : "Create secret"}</Button>{/if}
      </Sheet.Footer>
    </form>
  </Sheet.Content>
</Sheet.Root>
