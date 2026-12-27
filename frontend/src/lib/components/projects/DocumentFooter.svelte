<script lang="ts">
  /**
   * The lower edge of the note and the file editor: where the draft stands, Cancel and Save. When somebody
   * else saved the same document first, the two ways out of that instead.
   */
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import { SaveState } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { formatTime } from "#lib/utils/format.ts";
  import { savedMeanwhile } from "./documents-model.ts";

  type Props = {
    kind: "note" | "file"; pending: boolean; error: unknown; dirty: boolean;
    onCancel: () => void;
    /** Take over what was saved meanwhile, or keep the own text and replace it with the next save. */
    onTheirs: () => void; onMine: () => void;
    /** For a document without a page to read, which would offer it. */
    onDelete?: () => void;
  };
  let { kind, pending, error, dirty, onCancel, onTheirs, onMine, onDelete }: Props = $props();
  const clash = $derived(savedMeanwhile(error));
</script>

<Sheet.Footer>
  {#if clash}
    <p role="alert" class="min-w-0 flex-1 basis-64 text-body-sm text-warning">Changed by someone else{clash.at ? ` at ${formatTime(clash.at, { zone: false })}` : ""} while you edited.</p>
    <Button variant="outline" type="button" onclick={onTheirs}>Show their version</Button>
    <Button type="button" onclick={onMine}>Keep mine</Button>
  {:else}
    {#if error}<div id="{kind}-save-feedback" class="basis-full"><SaveState {error} /></div>{/if}
    {#if onDelete}<Button variant="ghost" type="button" class="-ml-3 hover:text-destructive" disabled={pending} onclick={onDelete}><Trash2 class="h-4 w-4" aria-hidden="true" />Delete</Button>{/if}
    <div class="mr-auto">{#if !error}<SaveState {pending} {dirty} />{/if}</div>
    <Button variant="outline" type="button" disabled={pending} onclick={onCancel}>Cancel</Button>
    <Button type="submit" aria-disabled={pending || undefined}>{pending ? "Saving…" : `Save ${kind}`}</Button>
  {/if}
</Sheet.Footer>
