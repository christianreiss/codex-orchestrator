<script lang="ts">
  /** The small mark that tells a file's kind beside its name. */
  import Archive from "@lucide/svelte/icons/file-archive";
  import Code from "@lucide/svelte/icons/file-text";
  import Image from "@lucide/svelte/icons/image";
  import Office from "@lucide/svelte/icons/file-type";
  import Other from "@lucide/svelte/icons/file";
  import Table from "@lucide/svelte/icons/file-spreadsheet";
  import Pdf from "@lucide/svelte/icons/book-open-text";
  import type { FileKind } from "#lib/api/chat.ts";
  import { KIND_LABELS } from "#lib/chat/files.ts";

  let { kind }: { kind: FileKind } = $props();
  const Icon = $derived({ image: Image, pdf: Pdf, text: Code, table: Table, office: Office, archive: Archive, other: Other }[kind] ?? Other);
</script>

<Icon class="h-4 w-4 shrink-0" aria-hidden="true" /><span class="sr-only">{KIND_LABELS[kind] ?? "File"}:</span>
