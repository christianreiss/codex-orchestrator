/**
 * How agents behave: the freedom each area gives them, the length of their answers and how they address
 * people. None of it is part of a document version. A draft is only what differs from the stored value,
 * so a change made elsewhere shows up here unless it is being edited.
 */
import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
import { addressFormApi, responseVerbosityApi } from "#lib/api/agents.ts";
import { agentPolicyProfilesApi, type SecurityAxisId, type SecurityLevels } from "#lib/api/agentPolicyProfiles.ts";

type Form = "informal" | "formal";
type Profiles = Awaited<ReturnType<typeof agentPolicyProfilesApi.list>>;
const PROFILES = ["agent-policy-profiles"] as const;
const VERBOSITY = ["response-verbosity"] as const;
const ADDRESS = ["address-form"] as const;
const same = (a: SecurityLevels, b: SecurityLevels): boolean => (Object.keys(b) as SecurityAxisId[]).every((id) => a[id] === b[id]);

export class RulesPostureState {
  private qc = useQueryClient();
  private profiles = createQuery(() => ({ queryKey: PROFILES, queryFn: () => agentPolicyProfilesApi.list() }));
  private verbosityQuery = createQuery(() => ({ queryKey: VERBOSITY, queryFn: () => responseVerbosityApi.get() }));
  private addressQuery = createQuery(() => ({ queryKey: ADDRESS, queryFn: () => addressFormApi.get() }));

  private levelsDraft = $state<SecurityLevels | null>(null);
  private verbosityDraft = $state<number | null>(null);
  private addressDraft = $state<Form | null>(null);

  catalog = $derived(this.profiles.data?.catalog ?? null);
  profile = $derived(this.profiles.data?.profiles.find((profile) => profile.is_default) ?? null);
  savedLevels = $derived(this.profile?.levels ?? this.catalog?.default_levels ?? null);
  levels = $derived(this.levelsDraft ?? this.savedLevels);
  verbosity = $derived(this.verbosityDraft ?? this.verbosityQuery.data?.level ?? 0);
  verbosityLevels = $derived(this.verbosityQuery.data?.levels ?? []);
  addressForm = $derived<Form>(this.addressDraft ?? this.addressQuery.data?.form ?? "informal");
  addressForms = $derived(this.addressQuery.data?.forms ?? []);

  loading = $derived(this.profiles.isPending || this.verbosityQuery.isPending || this.addressQuery.isPending);
  dirty = $derived(this.levelsDraft !== null || this.verbosityDraft !== null || this.addressDraft !== null);

  /** The areas this draft gives more freedom than hosts have today; saving asks about them once. */
  widened = $derived.by(() => {
    const { levels, savedLevels } = this;
    if (!levels || !savedLevels || !this.catalog) return [];
    return this.catalog.axes
      .filter((axis) => levels[axis.id] > savedLevels[axis.id])
      .map((axis) => ({ id: axis.id, label: axis.label, from: axis.bands[savedLevels[axis.id]] ?? "", to: axis.bands[levels[axis.id]] ?? "" }));
  });

  /**
   * Claude Code refuses to start as root in bypassPermissions, so those hosts are served `auto`. Read from
   * the stored profile, not the draft: it says what hosts get now.
   */
  rootHosts = $derived.by(() => {
    if (this.profile?.claude_permission_mode !== "bypassPermissions") return null;
    const hosts = this.profiles.data?.root_host_refs ?? [];
    const count = hosts.length || (this.profiles.data?.root_hosts ?? []).length;
    return count ? { hosts: hosts.slice(0, 3), more: count - Math.min(hosts.length, 3), count } : null;
  });

  setLevels(next: SecurityLevels): void {
    this.levelsDraft = this.savedLevels && same(next, this.savedLevels) ? null : next;
  }
  setLevel(id: SecurityAxisId, level: number): void {
    if (this.levels) this.setLevels({ ...this.levels, [id]: level });
  }
  setVerbosity(level: number): void {
    this.verbosityDraft = level === this.verbosityQuery.data?.level ? null : level;
  }
  setAddressForm(form: Form): void {
    this.addressDraft = form === this.addressQuery.data?.form ? null : form;
  }

  private saveLevels = createMutation(() => ({
    mutationFn: async (levels: SecurityLevels) => {
      if (!this.profile) throw new Error("The fleet has no default profile to update.");
      return { ...(await agentPolicyProfilesApi.update(this.profile.id, { levels })), sent: levels };
    },
    onSuccess: ({ profile, sent }) => {
      this.qc.setQueryData<Profiles>(PROFILES, (old) => old && { ...old, profiles: old.profiles.map((entry) => (entry.id === profile.id ? profile : entry)) });
      if (this.levelsDraft && same(this.levelsDraft, sent)) this.levelsDraft = null;
      void this.qc.invalidateQueries({ queryKey: PROFILES });
    },
  }));
  private saveVerbosity = createMutation(() => ({
    mutationFn: (level: number) => responseVerbosityApi.set(level),
    onSuccess: (result, sent) => {
      this.qc.setQueryData<typeof result>(VERBOSITY, (old) => ({ ...old, ...result }));
      if (this.verbosityDraft === sent) this.verbosityDraft = null;
      void this.qc.invalidateQueries({ queryKey: VERBOSITY });
    },
  }));
  private saveAddress = createMutation(() => ({
    mutationFn: (form: Form) => addressFormApi.set(form),
    onSuccess: (result, sent) => {
      this.qc.setQueryData<typeof result>(ADDRESS, (old) => ({ ...old, ...result }));
      if (this.addressDraft === sent) this.addressDraft = null;
      void this.qc.invalidateQueries({ queryKey: ADDRESS });
      // The render request carries no address form: the server reads the stored one.
      void this.qc.invalidateQueries({ queryKey: ["agents-render"] });
    },
  }));

  get saving(): boolean { return this.saveLevels.isPending || this.saveVerbosity.isPending || this.saveAddress.isPending; }
  get saved(): boolean { return this.saveLevels.isSuccess || this.saveVerbosity.isSuccess || this.saveAddress.isSuccess; }
  get error(): Error | null { return this.saveLevels.error ?? this.saveVerbosity.error ?? this.saveAddress.error; }

  save(): void {
    if (this.levelsDraft) this.saveLevels.mutate($state.snapshot(this.levelsDraft));
    if (this.verbosityDraft !== null) this.saveVerbosity.mutate(this.verbosityDraft);
    if (this.addressDraft !== null) this.saveAddress.mutate(this.addressDraft);
  }
  reset(): void {
    this.levelsDraft = this.verbosityDraft = this.addressDraft = null;
  }
}
