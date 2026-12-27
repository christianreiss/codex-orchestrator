<script lang="ts">
  /** The plus at the left of a composer (files, a photo, a recording) and what is attached so far, one quiet chip each. */
  import CameraIcon from '@lucide/svelte/icons/camera';
  import CircleStopIcon from '@lucide/svelte/icons/circle-stop';
  import FileIcon from '@lucide/svelte/icons/file';
  import MicIcon from '@lucide/svelte/icons/mic';
  import PaperclipIcon from '@lucide/svelte/icons/paperclip';
  import Plus from '@lucide/svelte/icons/plus';
  import RotateCwIcon from '@lucide/svelte/icons/rotate-cw';
  import VideoIcon from '@lucide/svelte/icons/video';
  import XIcon from '@lucide/svelte/icons/x';
  import * as Popover from '#lib/components/ui/popover/index.ts';
  import { onDestroy } from 'svelte';
  import { api } from '#lib/api/client.ts';
  import { Button } from '#lib/components/ui/button/index.ts';
  import { attachmentBase, uploadChatFile, type UploadItem } from '#lib/portal/chat-files.ts';
  let { session, items, onitems, disabled = false }: {session: string; items: UploadItem[]; onitems: (session: string, items: UploadItem[]) => void; disabled?: boolean} = $props();
  let open = $state(false);
  let error = $state('');
  let closed = false;
  let recording = $state<'audio' | 'video' | null>(null);
  let recorder: MediaRecorder | null = null;
  let stream: MediaStream | null = null;
  let captureTimer: ReturnType<typeof setTimeout> | undefined;
  const previews = new Map<File,string>();
  function preview(file:File) { let url=previews.get(file); if(!url) { url=URL.createObjectURL(file); previews.set(file,url); } return url; }
  const requests = new Map<string, AbortController>();
  function change(id: string, update: Partial<UploadItem>) { if (!closed) onitems(session, items.map(i => i.id === id ? {...i, ...update} : i)); }
  async function upload(item: UploadItem) {
    const abort = new AbortController(); requests.set(item.id, abort); change(item.id, {state:'uploading',error:undefined});
    try { await uploadChatFile(session, item, abort.signal, bytes => change(item.id, {progress:bytes / item.file.size})); change(item.id, {state:'ready',progress:1}); }
    catch(e) { change(item.id, {state:'failed',error: e instanceof Error ? e.message : 'Upload failed'}); }
    finally { requests.delete(item.id); }
  }
  async function add(files: File[]) {
    const limits = await api.get<{max_file_bytes:number; max_total_bytes:number;max_attachments:number}>('/admin/agent-chat/limits').catch(() => ({max_file_bytes:100*1024*1024,max_total_bytes:250*1024*1024,max_attachments:10}));
    if (closed) return;
    if (items.length + files.length > limits.max_attachments || files.some(f => !f.size || f.size > limits.max_file_bytes) || [...items.map(i => i.file),...files].reduce((s,f) => s+f.size,0) > limits.max_total_bytes) { error = 'Attachment limit exceeded: ten files, 100 MiB per file, 250 MiB total by default.'; return; }
    const next = files.map(file => ({id:crypto.randomUUID(),file,progress:0,state:'uploading' as const})); onitems(session, [...items,...next]); error = '';
    // Serial uploads keep memory and base64 request size bounded.
    for (const item of next) { if (closed) break; await upload(item); }
  }
  function chooseFiles(event: Event & { currentTarget: HTMLInputElement }) {
    const input = event.currentTarget;
    const files = Array.from(input.files ?? []);
    input.value = '';
    open = false;
    if (files.length) void add(files);
  }
  async function remove(item: UploadItem) { requests.get(item.id)?.abort(); onitems(session, items.filter(i => i.id !== item.id)); await api.delete(`${attachmentBase(session)}/${item.id}`).catch(() => {}); }
  function stop() { if (recorder?.state === 'recording') recorder.stop(); stream?.getTracks().forEach(t => t.stop()); clearTimeout(captureTimer); recording = null; }
  async function record(kind:'audio'|'video') {
    try {
      stream = await navigator.mediaDevices.getUserMedia({audio:true,video:kind === 'video'});
      if (closed) { stream.getTracks().forEach(t => t.stop()); return; }
      recorder = new MediaRecorder(stream); const chunks: Blob[] = []; const mime = recorder.mimeType || `${kind}/webm`;
      recorder.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
      recorder.onstop = () => { void add([new File(chunks, `${kind}-${Date.now()}.webm`, {type:mime.split(';')[0]})]); stream?.getTracks().forEach(t => t.stop()); recording = null; };
      recording = kind; recorder.start(1000); captureTimer = setTimeout(stop,900000);
    } catch(e) { error = e instanceof Error ? e.message : 'Recording unavailable'; stream?.getTracks().forEach(t => t.stop()); }
  }
  onDestroy(() => { closed = true; previews.forEach(url => URL.revokeObjectURL(url)); if(recorder) recorder.onstop = null; stop(); requests.forEach(r => r.abort()); onitems(session, items.map(i => i.state === 'uploading' ? {...i,state:'failed',error:'Upload paused; retry to resume.'} : i)); });
  const row = 'flex min-h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-left text-body outline-hidden transition-colors hover:bg-accent focus-within:ring-2 focus-within:ring-ring focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60 [&_svg]:h-4 [&_svg]:w-4 [&_svg]:text-muted-foreground pointer-coarse:min-h-11';
  const small = 'grid h-7 w-7 shrink-0 place-items-center rounded-md text-muted-foreground outline-hidden transition-colors hover:bg-secondary hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60';
</script>

<Popover.Root bind:open>
  <Popover.Trigger>
    {#snippet child({ props })}
      <Button {...props} type="button" variant="ghost" size="icon" class="rounded-full text-muted-foreground hover:text-foreground" {disabled} aria-label="Add attachments" title="Add attachments"><Plus class="h-4 w-4" /></Button>
    {/snippet}
  </Popover.Trigger>
  <Popover.Content side="top" align="start" class="w-52 p-1.5">
    <label class="{row} file-picker"><PaperclipIcon aria-hidden="true" />Attach files<input type="file" multiple class="sr-only" {disabled} onchange={chooseFiles} /></label>
    <label class="{row} file-picker"><CameraIcon aria-hidden="true" />Photo<input type="file" accept="image/*" capture="environment" class="sr-only" {disabled} onchange={chooseFiles} /></label>
    {#if !recording}
      <button type="button" class={row} {disabled} onclick={() => { open = false; void record('audio'); }}><MicIcon aria-hidden="true" />Record audio</button>
      <button type="button" class={row} {disabled} onclick={() => { open = false; void record('video'); }}><VideoIcon aria-hidden="true" />Record video</button>
    {/if}
  </Popover.Content>
</Popover.Root>
{#if items.length || error || recording}
  <div class="order-first col-span-full max-h-40 min-w-0 basis-full space-y-1.5 overflow-y-auto px-1 pb-0.5 pt-1 text-body-sm">
    {#if recording}<button type="button" class="inline-flex min-h-8 items-center gap-2 rounded-full bg-destructive-muted pl-2.5 pr-3 font-medium text-destructive-muted-foreground outline-hidden focus-visible:ring-2 focus-visible:ring-ring" onclick={stop}><CircleStopIcon class="h-4 w-4" aria-hidden="true" />Stop {recording} recording</button>{/if}
    {#if error}<p role="alert" class="px-1 text-destructive">{error}</p>{/if}
    {#if items.length}
      <ul class="flex flex-wrap gap-1.5" aria-label="Attached files">
        {#each items as item (item.id)}
          <li class="relative flex min-w-0 max-w-full items-center gap-2 overflow-hidden rounded-lg bg-muted py-1 pl-1.5 pr-1">
            {#if item.file.type.startsWith('image/')}<img src={preview(item.file)} alt="" class="h-8 w-8 shrink-0 rounded-md object-cover" />{:else}<span class="grid h-8 w-8 shrink-0 place-items-center text-muted-foreground"><FileIcon class="h-4 w-4" aria-hidden="true" /></span>{/if}
            <div class="min-w-0"><p class="flex min-w-0 whitespace-pre"><span class="min-w-0 max-w-56 truncate" title={item.file.name}>{item.file.name}</span><span class="shrink-0 tabular-nums {item.state === 'failed' ? 'text-destructive' : 'text-muted-foreground'}">{` · ${item.state === 'uploading' ? `${Math.round(item.progress * 100)}%` : item.state}`}</span></p>{#if item.error}<p class="break-words text-destructive">{item.error}</p>{/if}</div>
            <span class="flex shrink-0">
              {#if item.state === 'failed'}<button type="button" class={small} aria-label="Retry upload" title="Retry upload" onclick={() => upload(item)}><RotateCwIcon class="h-4 w-4" aria-hidden="true" /></button>{/if}
              <button type="button" class={small} {disabled} aria-label="Remove {item.file.name}" title="Remove" onclick={() => remove(item)}><XIcon class="h-4 w-4" aria-hidden="true" /></button>
            </span>
            {#if item.state === 'uploading'}<span class="absolute inset-x-0 bottom-0 h-0.5 origin-left bg-primary transition-transform duration-operator" style:transform="scaleX({item.progress})" aria-hidden="true"></span>{/if}
          </li>
        {/each}
      </ul>
    {/if}
  </div>
{/if}

<style>
  @media (any-pointer: coarse) {
    .file-picker { min-height: 44px; min-width: 44px; }
  }
</style>
