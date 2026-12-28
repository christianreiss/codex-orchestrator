<script lang="ts">
  /** Where the fleet's browser runs: beside Iris, or on a machine of its own with an address and a token. */
  import { untrack } from "svelte";
  import SideSheet from "#lib/components/access/SideSheet.svelte";
  import { browserChangeMutation, type BrowserChange, type BrowserSource, type BrowserState } from "#lib/api/browser.ts";
  import { DraftGuard, MoreOptions, SegmentedControl } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { ReadonlyCodeBlock } from "#lib/components/ui/code-block/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { PRODUCT_NAME } from "#lib/product.ts";
  import { askDiscard } from "#lib/utils/discard.svelte.ts";
  import { INSTALL_COMMAND } from "./browser-words";

  let { open, state: browser, start, onClose }: { open: boolean; state: BrowserState; /** Open with this place chosen. */ start?: BrowserSource; onClose: () => void } = $props();

  const PLACES: { value: BrowserSource; label: string }[] = [{ value: "local", label: `Beside ${PRODUCT_NAME}` }, { value: "remote", label: "Own machine" }];
  const blank = () => ({ source: browser.source, url: browser.remote_url ?? "", token: "", ca: "" });
  let form = $state(untrack(blank));
  let opened = $state.raw(untrack(blank));
  let errors = $state<{ url?: string; token?: string }>({});
  const save = browserChangeMutation(() => onClose());
  $effect(() => {
    if (!open) return;
    untrack(() => { opened = blank(); form = { ...opened, source: start ?? opened.source }; errors = {}; save.reset(); });
  });

  const dirty = $derived(open && JSON.stringify(form) !== JSON.stringify(opened));
  const moved = $derived(form.url.trim() !== (browser.remote_url ?? ""));
  async function leave(next: boolean): Promise<void> {
    if (next || save.isPending || (dirty && !(await askDiscard("Discard your changes to the browser?")))) return;
    onClose();
  }
  function submit(): void {
    const change: BrowserChange = { source: form.source };
    if (form.source === "remote") {
      errors = {
        url: /^https:\/\/[^\s/]+/.test(form.url.trim()) ? undefined : "Enter an address that starts with https://.",
        token: form.token.trim() || (browser.remote_token_set && !moved) ? undefined : "Enter the token of this browser.",
      };
      if (errors.url || errors.token) return;
      if (moved) change.remote_url = form.url.trim();
      if (form.token.trim()) change.remote_token = form.token.trim();
      if (form.ca.trim()) change.remote_ca = form.ca.trim();
    }
    save.mutate(change);
  }
</script>

<DraftGuard {dirty} />
<SideSheet {open} onOpenChange={leave} title="Where the browser runs" description="All agents share this one browser and its logins." onsubmit={submit} testId="browser-place">
  <SegmentedControl label="Place" options={PLACES} value={form.source} onChange={(source) => (form.source = source)} disabled={save.isPending} />
  {#if form.source === "local"}
    <ReadonlyCodeBlock label="Command on the server" value={INSTALL_COMMAND} rows={1} />
  {:else}
    <FormField id="browser-url" label="Address" hint="Serves /mcp and /v1 of BrowserOS Neo." error={errors.url}>
      {#snippet children(f)}<Input id="browser-url" bind:value={form.url} inputmode="url" autocomplete="off" spellcheck={false} placeholder="https://browser.example.org" disabled={save.isPending} aria-invalid={f.invalid} aria-describedby={f.describedBy} />{/snippet}
    </FormField>
    <FormField id="browser-token" label="Token" hint={browser.remote_token_set && !moved ? "One is stored. Leave this empty to keep it." : undefined} error={errors.token}>
      {#snippet children(f)}<Input id="browser-token" type="password" bind:value={form.token} autocomplete="off" disabled={save.isPending} aria-invalid={f.invalid} aria-describedby={f.describedBy} />{/snippet}
    </FormField>
    <MoreOptions summary={browser.remote_ca_set ? "Own certificate authority" : undefined}>
      <FormField id="browser-ca" label="CA certificate" hint="PEM. Only for a certificate from your own authority.">
        {#snippet children(f)}<Textarea id="browser-ca" bind:value={form.ca} rows={5} class="font-mono text-body-sm" spellcheck={false} disabled={save.isPending} aria-describedby={f.describedBy} />{/snippet}
      </FormField>
    </MoreOptions>
  {/if}
  {#if save.error}<p role="alert" class="rounded-lg bg-destructive-muted px-4 py-3 text-body-sm text-destructive-muted-foreground">{save.error.message}</p>{/if}
  {#snippet footer()}
    <Button variant="outline" onclick={() => leave(false)} disabled={save.isPending}>Cancel</Button>
    <Button type="submit" disabled={save.isPending || !dirty}>{save.isPending ? "Saving…" : "Save changes"}</Button>
  {/snippet}
</SideSheet>
