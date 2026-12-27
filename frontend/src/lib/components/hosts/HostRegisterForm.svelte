<script lang="ts" module>
  import type { Engine } from "../../constants/engines";
  import { VIP_LABEL, VIP_NOTE } from "./vip";
  export type HostOption = "trusted" | "curl_insecure" | "temporary" | "vip" | "daemon";
  export type HostFormEngine = Engine;

  /**
   * Each option is exactly one register flag; none implies another. `trusted` is `secure`: the host gets
   * the fleet's sign-ins without an opened access window. `curl_insecure` only relaxes the certificate
   * check of the installer and the host agent, it says nothing about trust. `more` options start folded.
   */
  export const HOST_OPTIONS: { id: HostOption; key: string; label: string; desc: string; more?: boolean }[] = [
    { id: "trusted", key: "1", label: "Trusted host", desc: "May fetch sign-ins at any time." },
    { id: "daemon", key: "9", label: "Remote starts", desc: "Start agents on it from here. Linux only." },
    { id: "temporary", key: "3", label: "Temporary", desc: "Removed 2 hours after its last contact.", more: true },
    { id: "vip", key: "4", label: VIP_LABEL, desc: VIP_NOTE, more: true },
    { id: "curl_insecure", key: "2", label: "Skip TLS check", desc: "For a server with a self-signed certificate.", more: true },
  ];

  /** How a typed hostname is compared with the registered ones. */
  export function hostnameKey(value: string): string {
    return value.trim().toLowerCase().replace(/\.$/, "");
  }

  /** The number key of each engine while the sheet is open. */
  const ENGINE_KEYS: Record<HostFormEngine, string> = { codex: "5", claude: "6", grok: "7", kimi: "8" };
</script>

<script lang="ts">
  /**
   * Add a host: its name, its engines and what it may do. Shared by the Hosts page sheet and the setup
   * wizard, so the two cannot drift. It owns the field state; the container owns what happens after
   * (`submit()` resolves with the response).
   *
   * Engines follow `defaultEngines` until the operator touches them: the setup status that supplies it
   * usually lands after the form mounts, and a one-time seed would stick at the fallback.
   */
  import { z } from "zod";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Label } from "#lib/components/ui/label/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import EnginePicker from "#lib/components/engines/EnginePicker.svelte";
  import { MoreOptions, Panel, SettingsRow } from "#lib/components/page/index.ts";
  import { engineLabel } from "#lib/constants/engines.ts";
  import { resolve } from "$app/paths";
  import { createRegisterHostMutation, hostsListQuery } from "#lib/api/hosts.ts";
  import { hostSpawnQuery } from "#lib/api/settings.ts";
  import { VIP_SPAWN_NOTE } from "./vip";
  import { invalidateSetup } from "#lib/api/setup.ts";
  import { autoCopyText } from "#lib/utils/clipboard.ts";
  import { useFleetEngines, fleetDisabledTitle } from "#lib/engines/fleet-engines.ts";
  import type { HostRegisterResponse } from "#lib/api/types.ts";
  import { ApiError } from "#lib/api/client.ts";

  type Props = {
    defaultEngines: HostFormEngine[];
    /** Prefix for element ids; two forms can be mounted at once. */
    idPrefix?: string;
    /** The container answers number keys: whether they work right now. Leave it out where there are none. */
    keysLive?: boolean;
    /** Hide the submit row; the container calls `submit()` itself. */
    hideSubmit?: boolean;
    /** Enter in the hostname field while `hideSubmit`: run the container's commit. */
    onSubmitRequested?: () => void;
    onCancel?: () => void;
  };

  let {
    defaultEngines,
    idPrefix = "host",
    keysLive,
    hideSubmit = false,
    onSubmitRequested,
    onCancel,
  }: Props = $props();

  const qc = useQueryClient();
  const register = createRegisterHostMutation();
  // An engine switched off fleet-wide is not part of the fleet: it gets no
  // card and cannot be added to a host (the server answers 409 anyway).
  const fleet = useFleetEngines();
  // Adding a hostname that is already registered is refused (D-3): the form
  // sends `create_only`, and says so before anything is sent when the host
  // list (the Hosts page has it loaded already) names it. A new key for an
  // existing host is "Renew key…" on its page.
  const hostList = hostsListQuery();
  const spawn = hostSpawnQuery();

  const schema = z.object({
    fqdn: z.string().trim().min(1, "Hostname is required"),
    engines: z.array(z.enum(["codex", "claude", "grok", "kimi"])).min(1, "Pick at least one engine"),
  });

  let fqdn = $state("");
  // Trusted by default: an operator registering a host by hand vouches for it.
  let options = $state<HostOption[]>(["trusted"]);
  let engines = $state<HostFormEngine[]>(["codex"]);
  let enginesTouched = $state(false);
  let errors = $state<Record<string, string>>({});
  let submitting = $state(false);

  $effect(() => {
    if (enginesTouched) return;
    const seed = defaultEngines.length > 0 ? defaultEngines : (["codex"] as HostFormEngine[]);
    const usable = seed.filter((engine) => $fleet.isEnabled(engine));
    // Every default switched off: fall back to the first engine still on, if any.
    engines = usable.length > 0 ? [...usable] : $fleet.enabled.slice(0, 1);
  });

  /** A name the server refused as already registered (the list may not show it, e.g. a stale list). */
  let refused = $state<{ key: string; id: number | string | null; fqdn: string } | null>(null);

  /** The registered host the typed hostname names, if any. */
  const existing = $derived.by(() => {
    const key = hostnameKey(fqdn);
    if (!key) return null;
    const match = (hostList.data?.hosts ?? []).find((host) => hostnameKey(host.fqdn ?? "") === key);
    if (match) return { id: match.id as number | string | null, fqdn: match.fqdn ?? fqdn.trim() };
    return refused?.key === key ? { id: refused.id, fqdn: refused.fqdn } : null;
  });

  /** The folded options that are on, so the closed line says so. */
  const moreSet = $derived(HOST_OPTIONS.filter((option) => option.more && options.includes(option.id)).map((option) => option.label).join(", "));

  /** The selection that would be registered: never a fleet-disabled engine. */
  const selectedEngines = $derived(engines.filter((engine) => $fleet.isEnabled(engine)));

  export function isBusy(): boolean {
    return submitting;
  }

  /** A hostname was typed; submitting would register something. */
  export function hasPendingInput(): boolean {
    return fqdn.trim() !== "";
  }

  /** The already registered host the typed name names; the form will not register it. */
  export function existingHost(): { id: number | string | null; fqdn: string } | null {
    return existing;
  }

  export function selectedOptions(): HostOption[] {
    return [...options];
  }

  /** A folded option answers its number key only while the option, and the key beside it, are in view (INT-4). */
  let moreOpen = $state(false);
  export function toggleOption(id: HostOption): void {
    if (!moreOpen && HOST_OPTIONS.find((option) => option.id === id)?.more) return;
    options = options.includes(id) ? options.filter((o) => o !== id) : [...options, id];
  }

  export function toggleEngine(id: HostFormEngine): void {
    // One guard for clicks and the sheet's 5/6/7 keys alike.
    if (!$fleet.isEnabled(id)) {
      toast.info(fleetDisabledTitle(engineLabel(id)));
      return;
    }
    enginesTouched = true;
    engines = engines.includes(id) ? engines.filter((e) => e !== id) : [...engines, id];
  }

  export function focus(): void {
    const input = document.getElementById(`${idPrefix}-fqdn`);
    if (!(input instanceof HTMLInputElement) || input.disabled) return;
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }

  /** Registers the host. Resolves null on validation or request failure. */
  export async function submit(): Promise<HostRegisterResponse | null> {
    errors = {};
    if ($fleet.enabled.length === 0) {
      errors = { engines: "Every engine is disabled fleet-wide. Turn one back on under Engines first." };
      return null;
    }
    const parsed = schema.safeParse({ fqdn, engines: selectedEngines });
    if (!parsed.success) {
      for (const issue of parsed.error.issues) errors[issue.path.join(".") || "_"] = issue.message;
      return null;
    }
    if (existing) {
      errors = { fqdn: "Already registered. Open the host to renew its key." };
      return null;
    }
    submitting = true;
    try {
      const data = await register.mutateAsync({
        create_only: true,
        fqdn: parsed.data.fqdn,
        engines: parsed.data.engines,
        secure: options.includes("trusted"),
        curl_insecure: options.includes("curl_insecure"),
        temporary: options.includes("temporary"),
        vip: options.includes("vip"),
        daemon_enabled: options.includes("daemon"),
      });
      void qc.invalidateQueries({ queryKey: ["hosts"] });
      invalidateSetup(qc);
      const name = data.host.fqdn ?? parsed.data.fqdn;
      await autoCopyText(
        data.installer.command,
        `${name} added; install command copied`,
        `${name} added`,
      );
      return data;
    } catch (err) {
      if (err instanceof ApiError && err.code === "host_fqdn_conflict") {
        const body = (err.body ?? {}) as { host_id?: number; fqdn?: string };
        refused = { key: hostnameKey(parsed.data.fqdn), id: body.host_id ?? null, fqdn: body.fqdn ?? parsed.data.fqdn };
        void qc.invalidateQueries({ queryKey: ["hosts"] });
        errors = { fqdn: "Already registered. Open the host to renew its key." };
        return null;
      }
      toast.error(err instanceof Error ? err.message : "Could not add the host");
      return null;
    } finally {
      submitting = false;
    }
  }
</script>

<!-- The key of an option, on screen while the keys work; its room stays, so nothing moves. -->
{#snippet key(name: string)}{#if keysLive !== undefined}<kbd class={["keyboard-key transition-opacity duration-operator pointer-coarse:hidden", !keysLive && "opacity-0"]} aria-hidden="true">{name}</kbd>{/if}{/snippet}

{#snippet option(opt: (typeof HOST_OPTIONS)[number])}
  <SettingsRow label={opt.label} labelFor="{idPrefix}-{opt.id}" description={opt.id === "vip" && spawn.data?.enabled ? `${opt.desc} ${VIP_SPAWN_NOTE}` : opt.desc} descriptionId="{idPrefix}-{opt.id}-about">
    {#snippet control()}{@render key(opt.key)}<Switch id="{idPrefix}-{opt.id}" checked={options.includes(opt.id)} disabled={submitting} aria-label={opt.label} aria-describedby="{idPrefix}-{opt.id}-about" aria-keyshortcuts={keysLive === undefined ? undefined : opt.key} onCheckedChange={() => toggleOption(opt.id)} />{/snippet}
    {#snippet note()}{#if opt.id === "daemon" && options.includes("daemon")}<p class="text-body-sm text-muted-foreground">Requires root and enabled Agent Messaging. Without root, run <code class="font-mono text-caption">sudo cxx daemon install</code> there afterwards.</p>{/if}{/snippet}
  </SettingsRow>
{/snippet}

<form
  class="space-y-6"
  novalidate
  onsubmit={(event) => {
    event.preventDefault();
    if (!hideSubmit) void submit();
    else onSubmitRequested?.();
  }}
>
  <div class="space-y-2">
    <FormField id="{idPrefix}-fqdn" label="Hostname (FQDN)" error={errors.fqdn}>
      {#snippet children(f)}
        <Input
          id="{idPrefix}-fqdn"
          class="font-mono"
          placeholder="worker-1.example.com"
          bind:value={fqdn}
          autocomplete="off"
          autocapitalize="off"
          spellcheck={false}
          disabled={submitting}
          aria-invalid={f.invalid}
          aria-describedby={[f.describedBy, existing ? `${idPrefix}-fqdn-existing` : null].filter(Boolean).join(" ") || undefined}
        />
      {/snippet}
    </FormField>
    {#if existing}
      <p id="{idPrefix}-fqdn-existing" role="status" class="animate-arrive text-body-sm text-muted-foreground">
        <span class="font-mono">{existing.fqdn}</span> is already registered.
        {#if existing.id !== null}<a class="link" href={resolve(`hosts/${existing.id}`)}>Open host</a> to renew its key.{:else}Open the host to renew its key.{/if}
      </p>
    {/if}
  </div>

  <div class="space-y-2">
    <Label id="{idPrefix}-engines-label">Engines</Label>
    <EnginePicker engines={$fleet.enabled} selected={selectedEngines} onToggle={toggleEngine} disabled={submitting} labelledby="{idPrefix}-engines-label" describedby={errors.engines ? `${idPrefix}-engines-error` : undefined}>
      {#snippet mark(engine)}{@render key(ENGINE_KEYS[engine])}{/snippet}
    </EnginePicker>
    {#if errors.engines}<p id="{idPrefix}-engines-error" class="text-body-sm text-destructive">{errors.engines}</p>{/if}
  </div>

  <div class="space-y-3">
    <Panel>{#each HOST_OPTIONS.filter((opt) => !opt.more) as opt (opt.id)}{@render option(opt)}{/each}</Panel>
    <MoreOptions summary={moreSet} bind:open={moreOpen}>
      <Panel>{#each HOST_OPTIONS.filter((opt) => opt.more) as opt (opt.id)}{@render option(opt)}{/each}</Panel>
    </MoreOptions>
  </div>

  {#if !hideSubmit}
    <div class="flex justify-end gap-2">
      {#if onCancel}<Button variant="outline" type="button" onclick={onCancel}>Cancel</Button>{/if}
      <Button type="submit" disabled={submitting || existing !== null}>{submitting ? "Adding…" : "Add host"}</Button>
    </div>
  {/if}
</form>
