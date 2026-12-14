<script lang="ts" module>
  import type { Engine } from "../../constants/engines";
  import { VIP_LABEL, VIP_NOTE } from "./vip";
  export type HostOption = "trusted" | "curl_insecure" | "temporary" | "vip" | "daemon";
  export type HostFormEngine = Engine;

  /**
   * Each chip maps to exactly one register flag; none implies another.
   * `trusted` is `secure`: the host gets auth without an admin-opened
   * approval window. `curl_insecure` only relaxes TLS verification in the
   * installer and wrapper — it says nothing about trust.
   */
  export const HOST_OPTIONS: { id: HostOption; key: string; label: string; desc: string }[] = [
    { id: "trusted", key: "1", label: "Trusted", desc: "Never asks for access" },
    { id: "curl_insecure", key: "2", label: "Skip TLS verification", desc: "For self-signed certificates" },
    { id: "temporary", key: "3", label: "Temporary", desc: "Removed 2 hours after its last contact" },
    { id: "vip", key: "4", label: VIP_LABEL, desc: VIP_NOTE },
    { id: "daemon", key: "9", label: "Remote sessions (Linux service)", desc: "Start agent sessions from the console" },
  ];

  /** How a typed hostname is compared with the registered ones. */
  export function hostnameKey(value: string): string {
    return value.trim().toLowerCase().replace(/\.$/, "");
  }

  export const HOST_ENGINE_OPTIONS: { id: HostFormEngine; key: string; label: string; desc: string }[] = [
    { id: "codex", key: "5", label: "Codex", desc: "OpenAI Codex CLI (cdx)" },
    { id: "claude", key: "6", label: "Claude", desc: "Claude Code (clx)" },
    { id: "grok", key: "7", label: "Grok", desc: "Grok Build (cgx)" },
    { id: "kimi", key: "8", label: "Kimi Code", desc: "Kimi CLI (ckx)" },
  ];
</script>

<script lang="ts">
  /**
   * Host registration form shared by the Hosts page sheet and the setup
   * wizard, so the two cannot drift. Owns the field state; the container owns
   * what happens after (`submit()` resolves with the response).
   *
   * Engines follow `defaultEngines` until the operator touches them — the
   * setup status that supplies it usually lands after the form mounts, and a
   * one-time seed would stick at the fallback.
   */
  import { z } from "zod";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Label } from "#lib/components/ui/label/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { ChoiceCard } from "#lib/components/ui/choice-card/index.ts";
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
    /** Show the 1–8 keyboard hints (the sheet binds those keys). */
    showShortcuts?: boolean;
    /** Hide the submit row; the container calls `submit()` itself. */
    hideSubmit?: boolean;
    /** Enter in the hostname field while `hideSubmit`: run the container's commit. */
    onSubmitRequested?: () => void;
    onCancel?: () => void;
  };

  let {
    defaultEngines,
    idPrefix = "host",
    showShortcuts = false,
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

  export function toggleOption(id: HostOption): void {
    options = options.includes(id) ? options.filter((o) => o !== id) : [...options, id];
  }

  export function toggleEngine(id: HostFormEngine): void {
    // One guard for clicks and the sheet's 5/6/7 keys alike.
    if (!$fleet.isEnabled(id)) {
      toast.info(fleetDisabledTitle(HOST_ENGINE_OPTIONS.find((opt) => opt.id === id)?.label ?? id));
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
        `Registered ${name}; installer command copied`,
        `Registered ${name}`,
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
      toast.error(err instanceof Error ? err.message : "Registration failed");
      return null;
    } finally {
      submitting = false;
    }
  }
</script>

<form
  class="space-y-5"
  onsubmit={(event) => {
    event.preventDefault();
    if (!hideSubmit) void submit();
    else onSubmitRequested?.();
  }}
>
  <FormField id="{idPrefix}-fqdn" label="Hostname (FQDN)" error={errors.fqdn}>
    {#snippet children(f)}
      <Input
        id="{idPrefix}-fqdn"
        placeholder="worker-1.example.com"
        bind:value={fqdn}
        autocomplete="off"
        disabled={submitting}
        aria-invalid={f.invalid}
        aria-describedby={[f.describedBy, existing ? `${idPrefix}-fqdn-existing` : null].filter(Boolean).join(" ") || undefined}
      />
    {/snippet}
  </FormField>
  {#if existing}
    <div id="{idPrefix}-fqdn-existing" role="status" class="rounded-md border p-3 text-body-sm">
      <p>
        <span class="font-mono">{existing.fqdn}</span> is already registered. Adding it again is not possible; to give it a
        new key, open the host and use <strong>Renew key…</strong>.
      </p>
      {#if existing.id !== null}
        <a class="mt-1 inline-flex min-h-9 items-center font-medium underline underline-offset-4" href={resolve(`hosts/${existing.id}`)}>Open host</a>
      {/if}
    </div>
  {/if}

  <div class="space-y-2">
    <Label id="{idPrefix}-options-label">Options</Label>
    <div role="group" aria-labelledby="{idPrefix}-options-label" class="grid grid-cols-1 gap-2 sm:grid-cols-3">
      {#each HOST_OPTIONS as opt (opt.id)}
        <ChoiceCard
          mode="checkbox"
          size="sm"
          title={opt.label}
          description={opt.id === "vip" && spawn.data?.enabled ? `${opt.desc} ${VIP_SPAWN_NOTE}` : opt.desc}
          class={opt.id === "daemon" ? "sm:col-span-2" : undefined}
          checked={options.includes(opt.id)}
          onSelect={() => toggleOption(opt.id)}
        >
        </ChoiceCard>
      {/each}
    </div>
    {#if options.includes("daemon")}
      <p class="text-body-sm text-muted-foreground">
        Requires root and enabled Agent Messaging. Without root, run
        <code>sudo cxx daemon install</code> after installing the host.
      </p>
    {/if}
  </div>

  <div class="space-y-2">
    <Label id="{idPrefix}-engines-label">Engines</Label>
    <div
      role="group"
      aria-labelledby="{idPrefix}-engines-label"
      aria-describedby={errors.engines ? `${idPrefix}-engines-error` : undefined}
      class="grid grid-cols-1 gap-2 sm:grid-cols-3"
    >
      {#each HOST_ENGINE_OPTIONS.filter((opt) => $fleet.isEnabled(opt.id)) as opt (opt.id)}
        <ChoiceCard
          mode="checkbox"
          size="sm"
          title={opt.label}
          description={opt.desc}
          checked={selectedEngines.includes(opt.id)}
          onSelect={() => toggleEngine(opt.id)}
        >
        </ChoiceCard>
      {/each}
    </div>
    {#if showShortcuts}<p class="text-caption text-muted-foreground">Keys 1-4 and 9 toggle the options, 5-8 the engines.</p>{/if}
    {#if errors.engines}<p id="{idPrefix}-engines-error" class="text-body-sm text-destructive">{errors.engines}</p>{/if}
  </div>

  {#if !hideSubmit}
    <div class="flex justify-end gap-2 pt-2">
      {#if onCancel}
        <Button variant="ghost" type="button" onclick={onCancel}>Cancel</Button>
      {/if}
      <Button type="submit" disabled={submitting || existing !== null}>
        {submitting ? "Registering…" : "Register host"}
      </Button>
    </div>
  {/if}
</form>
