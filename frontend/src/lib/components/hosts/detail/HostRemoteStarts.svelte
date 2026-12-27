<script lang="ts">
  /** Agents started on this host from the console: on or off, as which user, how many at once. */
  import { resolve } from "$app/paths";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { DraftGuard, EditorForm, MoreOptions, ReadOnly, SettingsRow } from "#lib/components/page/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { configureDaemon, daemonDefaults, hostDaemonQuery, type DaemonHost, type DaemonSettings } from "#lib/api/hostDaemons.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { formatDateTime } from "#lib/utils/format.ts";
  import DaemonIndicator from "../DaemonIndicator.svelte";

  let { id }: { id: string } = $props();

  // The host page keys this component by host id, so one instance belongs to one host.
  // svelte-ignore state_referenced_locally
  const query = hostDaemonQuery(id), save = configureDaemon(useQueryClient(), id);
  const canManage = $derived($authStore.can("agent_messaging.manage"));
  const locked = $derived(!canManage || !!query.error || save.isPending);

  const pick = (d: DaemonHost): DaemonSettings => ({
    enabled: d.enabled, resident_enabled: d.resident_enabled ?? false, username: d.username, default_cwd: d.default_cwd, max_parallel: d.max_parallel,
    idle_minutes: d.idle_minutes, question_minutes: d.question_minutes, lifetime_minutes: d.lifetime_minutes, expires_at: d.expires_at,
  });
  let settings = $state<DaemonSettings>({ ...daemonDefaults });
  let dirty = $state(false);
  $effect(() => { if (query.data && !dirty) settings = pick(query.data); });
  const edit = () => { dirty = true; save.reset(); };
  /** The server's own limits, said at the field before it has to refuse. */
  const LIMITS = { max_parallel: 64, idle_minutes: 1440, question_minutes: 10_080 } as const;
  const wrong = (field: keyof typeof LIMITS) => (Number.isInteger(settings[field]) && settings[field] >= 1 && settings[field] <= LIMITS[field] ? undefined : `A whole number from 1 to ${LIMITS[field]}.`);
  const nobody = $derived(settings.username.trim() ? undefined : "Enter the user agents run as.");
  const relative = $derived(settings.default_cwd && !settings.default_cwd.startsWith("/") ? "A full path, starting with a slash." : undefined);
  const valid = $derived(!nobody && !relative && !wrong("max_parallel") && !wrong("idle_minutes") && !wrong("question_minutes"));
  async function submit(): Promise<void> {
    try { await save.mutateAsync(settings); dirty = false; } catch { /* The editor shows it; the draft stays. */ }
  }
  const value = $derived(query.isPending ? "Loading…" : !query.data ? "Not available" : query.data.enabled ? `On, as ${query.data.username}` : query.data.resident_enabled ? "Only connected" : "Off");
  const until = $derived(query.data?.lifetime_minutes ? (query.data.deadline_expired ? "Its time is over; running work ends first." : query.data.expires_at ? `Until ${formatDateTime(query.data.expires_at)}` : `For ${query.data.lifetime_minutes} minutes from its first connection`) : null);
</script>

{#snippet number(id: string, field: keyof typeof LIMITS, label: string)}
  <FormField {id} {label} error={dirty ? wrong(field) : undefined}>
    {#snippet children(f)}<Input {id} class="w-28" type="number" min="1" max={LIMITS[field]} bind:value={settings[field]} disabled={locked} oninput={edit} aria-describedby={f.describedBy} aria-invalid={f.invalid} />{/snippet}
  </FormField>
{/snippet}

<DraftGuard {dirty} />
<SettingsRow id="host-remote" testId="host-remote" label="Remote starts" description="Start agents on this host from here." {value} {dirty}
  error={query.error ? `Could not load remote settings: ${query.error.message}.` : null} onRetry={() => void query.refetch()} retryLabel="Retry remote settings">
  {#snippet info()}
    <p>First time on a host: <code class="font-mono text-caption">sudo cxx daemon install</code>. Later updates come with cxx and wait until no work runs.</p>
    <p>Remote starts need Agent Messaging and, on an untrusted host, open access. Running sessions keep that access open.</p>
  {/snippet}
  {#snippet note()}
    <DaemonIndicator host={query.data} variant="detail" />
    {#if until}<p class="text-body-sm text-muted-foreground">{until}</p>{/if}
    {#if query.data?.enabled && query.data.access && !query.data.access.secure}
      <p class="relative z-10 text-body-sm text-muted-foreground">Remote starts on an untrusted host need open access (<a href="#host-access" class="link">Access</a>).</p>
    {/if}
  {/snippet}
  {#if query.data}
    {#if !canManage}<ReadOnly needs="agent_messaging.manage" />{/if}
    <EditorForm label="Remote starts" onSave={() => void submit()} onReset={() => { if (query.data) settings = pick(query.data); dirty = false; save.reset(); }} {dirty} {valid} disabled={locked} pending={save.isPending} saved={save.isSuccess} error={save.error}>
      <label class="flex w-fit items-center gap-2.5 text-body"><Switch id="host-daemon-enabled" checked={settings.enabled} disabled={locked} aria-label="Enable remote starts" onCheckedChange={(on) => { settings.enabled = on; edit(); }} />Allow remote starts</label>
      <div class="grid gap-4 sm:grid-cols-2">
        <FormField id="host-daemon-user" label="Service account" error={dirty ? nobody : undefined}>
          {#snippet children(f)}<Input id="host-daemon-user" bind:value={settings.username} disabled={locked} required autocomplete="off" oninput={edit} aria-describedby={f.describedBy} aria-invalid={f.invalid} />{/snippet}
        </FormField>
        <FormField id="host-daemon-cwd" label="Working directory" error={dirty ? relative : undefined}>
          {#snippet children(f)}<Input id="host-daemon-cwd" bind:value={settings.default_cwd} disabled={locked} placeholder="Home of the service account" autocomplete="off" oninput={edit} aria-describedby={f.describedBy} aria-invalid={f.invalid} />{/snippet}
        </FormField>
      </div>
      <MoreOptions summary="{settings.max_parallel} at once, idle after {settings.idle_minutes} minutes">
        <label class="flex w-fit items-center gap-2.5 text-body"><Switch id="host-communicator-resident" checked={settings.resident_enabled ?? false} disabled={locked} aria-label="Keep communicator running" onCheckedChange={(on) => { settings.resident_enabled = on; edit(); }} />Stay connected without remote starts</label>
        <div class="flex flex-wrap gap-x-6 gap-y-4">
          {@render number("host-daemon-slots", "max_parallel", "Agents at once")}
          {@render number("host-daemon-idle", "idle_minutes", "Idle timeout (minutes)")}
          {@render number("host-daemon-question", "question_minutes", "Question timeout (minutes)")}
        </div>
      </MoreOptions>
    </EditorForm>
    {#if query.data.spawn}<p class="break-all text-body-sm text-muted-foreground">Set up by <a class="link" href={resolve(`hosts/${query.data.spawn.sourceHostId}`)}>host {query.data.spawn.sourceHostId}</a>, operation <code class="font-mono text-caption">{query.data.spawn.operationId}</code></p>{/if}
  {/if}
</SettingsRow>
