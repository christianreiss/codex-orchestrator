<script lang="ts">
  /**
   * First-run setup: which step is open, which are done, and what the one button does. The position lives
   * here, mirrored to `?step=` for links and reloads and stored on the server so the Overview can offer to
   * resume. Only the first two steps block: a browser cannot repair the server, and nothing can be written
   * before an owner is signed in. Everything after may be skipped, except the model defaults: they are
   * stored whatever way that step is left.
   */
  import { onMount } from "svelte";
  import { goto } from "$app/navigation";
  import { page } from "$app/state";
  import { resolve } from "$app/paths";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { Alert, AlertDescription, AlertTitle } from "#lib/components/ui/alert/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { ApiError } from "#lib/api/client.ts";
  import { agentName } from "#lib/components/agents/session-text.ts";
  import DiscardQuestion from "#lib/components/layout/DiscardQuestion.svelte";
  import { AuthShell, DraftGuard } from "#lib/components/page/index.ts";
  import type { Engine } from "#lib/constants/engines.ts";
  import { STEP_LABELS, stepMeta } from "#lib/components/setup/step-meta.ts";
  import { stepMark } from "#lib/components/setup/step-marks.ts";
  import WizardShell from "#lib/components/setup/WizardShell.svelte";
  import type { WizardStepMeta } from "#lib/components/setup/WizardShell.svelte";
  import InfrastructureStep from "#lib/components/setup/InfrastructureStep.svelte";
  import OwnerStep from "#lib/components/setup/OwnerStep.svelte";
  import EnginesStep from "#lib/components/setup/EnginesStep.svelte";
  import AuthStep from "#lib/components/setup/AuthStep.svelte";
  import DefaultsStep from "#lib/components/setup/DefaultsStep.svelte";
  import PolicyStep from "#lib/components/setup/PolicyStep.svelte";
  import ModulesStep from "#lib/components/setup/ModulesStep.svelte";
  import CollaborationStep from "#lib/components/setup/CollaborationStep.svelte";
  import HostStep from "#lib/components/setup/HostStep.svelte";
  import {
    SETUP_STEPS,
    createProbeRunnerMutation,
    createSetupWizardMutation,
    credentialStateOf,
    defaultEnginesOf,
    isSetupStep,
    setupStatusQuery,
    type SetupStatus,
    type SetupStep,
    type SetupWizardUpdate,
  } from "#lib/api/setup.ts";
  import { askDiscard } from "#lib/utils/discard.svelte.ts";
  import { PRODUCT_NAME } from "#lib/product.ts";

  const qc = useQueryClient();
  const status = setupStatusQuery();
  const wizardMutation = createSetupWizardMutation(qc);
  // "Check again" probes the auth runner before re-reading, so a repaired runner clears without a restart.
  const probeRunner = createProbeRunnerMutation();
  const rechecking = $derived(status.isFetching || probeRunner.isPending);

  let current = $state<SetupStep>("infrastructure");
  let engines = $state<Engine[]>(["codex"]);
  /**
   * Whether `engines` is an answer. Skip on the Engines step leaves it false,
   * so the wizard never records a choice the operator did not make.
   */
  let enginesAnswered = $state(false);
  /** Furthest step reached, by id — hiding `auth` must not shift the marks. */
  let furthest = $state<SetupStep>("infrastructure");
  /** Steps Skip was pressed on, and steps that were opened, this session. */
  let skippedSteps = $state<SetupStep[]>([]);
  let openedSteps = $state<SetupStep[]>([]);
  let hydrated = false;
  /** An established fleet without a step in the link belongs on the Overview. */
  let returning = $state(false);
  let finishing = $state(false);

  let ownerStep = $state<OwnerStep | null>(null);
  let authStep = $state<AuthStep | null>(null);
  let defaultsStep = $state<DefaultsStep | null>(null);
  let policyStep = $state<PolicyStep | null>(null);
  let modulesStep = $state<ModulesStep | null>(null);
  let collabStep = $state<CollaborationStep | null>(null);
  let hostStep = $state<HostStep | null>(null);

  const data = $derived(status.data ?? null);
  const unauthorized = $derived(status.error instanceof ApiError && status.error.status === 401);
  const criticalFailing = $derived(
    (data?.checks ?? []).some((check) => check.critical && !check.ok),
  );
  const infrastructureBlock = $derived(
    status.isPaused ? "Waiting for the network." :
    rechecking ? "Checking…" :
    status.isError ? "Check again first." :
    criticalFailing ? "Fix the failing checks first." : undefined,
  );

  const order = (step: SetupStep): number => SETUP_STEPS.indexOf(step);
  const later = (a: SetupStep, b: SetupStep): SetupStep => (order(a) >= order(b) ? a : b);

  // Without an engine there is nothing to connect, so that step is not in the list at all.
  const visible = $derived(SETUP_STEPS.filter((step) => !(step === "auth" && engines.length === 0)));
  const credentialsVerified = $derived(data !== null && engines.length > 0 && engines.every((engine) => credentialStateOf(data, engine) === "verified"));
  const steps = $derived<WizardStepMeta[]>(
    visible.map((id) => ({
      id,
      label: STEP_LABELS[id],
      mark: data
        ? stepMark(id, {
            passed: order(id) < order(furthest),
            skipped: new Set(skippedSteps),
            opened: new Set(openedSteps),
            ownerCreated: data.owner_created,
            criticalComplete: data.critical_complete,
            enginesAnswered: data.wizard.engines !== null,
            credentialsVerified,
            fleetDefaultsSaved: (data.next_actions ?? []).some((a) => a.id === "fleet_defaults" && a.complete),
            hostCount: data.hosts?.total ?? 0,
          })
        : null,
      reachable: order(id) <= order(furthest),
    })),
  );

  /** The engines the wizard would record if asked now. */
  function answeredEngines(status: SetupStatus): Engine[] {
    return status.wizard.engines ? [...status.wizard.engines] : defaultEnginesOf(status);
  }

  // The position is set once, before the first step is drawn: the link wins over the stored progress.
  // Without one, a server that has an owner opens past the steps nobody can act on any more.
  $effect.pre(() => {
    if (hydrated || !data) return;
    hydrated = true;
    const fromUrl = page.url.searchParams.get("step");
    if (data.owner_created && data.hosts?.total > 0 && !isSetupStep(fromUrl)) {
      returning = true;
      void goto(resolve("dashboard"), { replace: true });
      return;
    }
    const wizard = data.wizard;
    engines = answeredEngines(data);
    enginesAnswered = wizard.engines !== null;

    const floor: SetupStep =
      data.owner_created && data.critical_complete ? "engines" : "infrastructure";
    const resumed = later(wizard.last_step ?? "infrastructure", floor);
    let target: SetupStep = isSetupStep(fromUrl) ? fromUrl : resumed;
    if (target === "auth" && engines.length === 0) target = "defaults";
    current = target;
    openedSteps = [target];
    // A deep link to an earlier step keeps what was already reached.
    furthest = later(furthest, later(target, resumed));
  });

  // `/setup` renders outside the layout's auth redirect, so a lapsed session
  // is handled here: the status endpoint answers 401 once an owner exists.
  $effect(() => {
    if (unauthorized) {
      void goto(resolve(`login?next=${encodeURIComponent("/setup")}`), { replace: true });
    }
  });

  function syncUrl(step: SetupStep): void {
    const url = new URL(page.url.href);
    url.searchParams.set("step", step);
    void goto(url, { replace: true, reset: false });
  }

  function record(update: SetupWizardUpdate): void {
    wizardMutation.mutate(update);
  }

  /** Bookmark payload; engines ride along only once they are an answer. */
  function progress(step: SetupStep): SetupWizardUpdate {
    return enginesAnswered ? { last_step: step, engines } : { last_step: step };
  }

  function navigate(step: SetupStep): void {
    current = step;
    if (!openedSteps.includes(step)) openedSteps = [...openedSteps, step];
    furthest = later(furthest, step);
    syncUrl(step);
    record(progress(step));
  }

  /** A step takes what was typed in it along, so leaving one without its button asks first. */
  const mayLeave = async (): Promise<boolean> => !unsaved || (await askDiscard("Leave without saving your changes?"));

  /** Back, and a step chosen from the list. */
  async function leave(step: SetupStep): Promise<void> {
    // The shared features need the model defaults, so Back stores them too; if that fails the checklist keeps the item open.
    if (current === "defaults") await defaultsStep?.persist();
    else if (!(await mayLeave())) return;
    navigate(step);
  }

  function advance(): void {
    const next = visible[visible.indexOf(current) + 1];
    if (next) navigate(next);
    else void finish();
  }

  async function finish(): Promise<void> {
    finishing = true;
    // With the first agent there, setup ends in its conversation.
    const target = resolve(agent ? `agents?session=${encodeURIComponent(agent.id)}` : "dashboard");
    try {
      await wizardMutation.mutateAsync({ ...progress(current), completed: true });
      await goto(target);
    } catch {
      // Recording completion is bookkeeping; never trap the operator here.
      await goto(target);
    } finally {
      finishing = false;
    }
  }

  /**
   * Steps that write expose `persist()`/`submit()`. A false return means the
   * write failed, validation rejected, or the step has something to show
   * first (a one-time link, an install command), so the wizard holds position.
   */
  async function next(): Promise<void> {
    const leaving = current;
    switch (current) {
      case "owner": {
        if (!(await ownerStep?.submit())) return;
        void status.refetch();
        break;
      }
      case "engines":
        enginesAnswered = true;
        break;
      case "auth":
        if (!(await authStep?.submit())) return;
        break;
      case "defaults":
        if (!(await defaultsStep?.persist())) return;
        break;
      case "policy":
        if (!(await policyStep?.persist())) return;
        break;
      case "modules":
        if (!(await modulesStep?.persist())) return;
        break;
      case "collaboration":
        if (!(await collabStep?.persist())) return;
        break;
      case "host":
        // A typed hostname is added first; the step then shows its install, and the next press finishes.
        if (hostStep?.hasPendingInput()) {
          await hostStep.submit();
          return;
        }
        break;
      default:
        break;
    }
    skippedSteps = skippedSteps.filter((step) => step !== leaving);
    advance();
  }

  /** Skip moves on without answering — except where moving on needs a write. */
  async function skip(): Promise<void> {
    if (!(await mayLeave())) return;
    let stored = false;
    switch (current) {
      case "engines":
        // Leave the previous answer (or the server default) in force.
        if (data) engines = answeredEngines(data);
        break;
      case "defaults":
        // Skip is offered here only after a refused save. The client-config row is what turns MCP on, so
        // it is tried once more; the checklist keeps the item open if that fails too.
        stored = (await defaultsStep?.persist()) ?? false;
        break;
      case "host":
        await next();
        return;
      default:
        break;
    }
    if (!stored && !skippedSteps.includes(current)) skippedSteps = [...skippedSteps, current];
    advance();
  }

  // Steps expose functions, not derived values (Svelte cannot export those); reading them here still tracks.
  const handles = $derived({ infrastructure: null, owner: ownerStep, engines: null, auth: authStep, defaults: defaultsStep, policy: policyStep, modules: modulesStep, collaboration: collabStep, host: hostStep });
  const busy = $derived(finishing || (handles[current]?.isBusy() ?? false));
  const problem = $derived.by(() => {
    const handle = handles[current];
    return handle && "problem" in handle ? handle.problem() : null;
  });
  /** Something is typed or switched here that only the step's button stores. */
  const unsaved = $derived.by(() => {
    const handle = handles[current];
    return Boolean(handle && "hasPendingInput" in handle && handle.hasPendingInput());
  });

  const agent = $derived(hostStep?.firstAgent() ?? null);
  const meta = $derived(
    stepMeta(current, {
      ownerCreated: Boolean(data?.owner_created),
      authHasInput: authStep?.hasPendingInput() ?? false,
      authOpen: !credentialsVerified,
      defaultsRefused: defaultsStep?.refused() ?? false,
      rulesByHand: policyStep?.byHand() ?? false,
      hostHasInput: hostStep?.hasPendingInput() ?? false,
      hostInstalling: hostStep?.installing() ?? false,
      hostReady: hostStep?.readyHost() ?? null,
      agentName: agent && agentName(agent),
    }),
  );

  onMount(() => {
    void status.refetch();
  });

  /** Probe the runner, then re-read every check; a failed probe still re-reads the rest. */
  function recheck(): void {
    probeRunner.reset();
    probeRunner.mutate(undefined, { onSettled: () => void status.refetch({ cancelRefetch: false }) });
  }

  /** One placeholder for every "nothing to show yet" state. */
  const gate = $derived.by<{ kind: "error" | "wait"; message: string } | null>(() => {
    if (unauthorized) return { kind: "wait", message: "Your session has ended. Redirecting to sign in…" };
    if (status.isError && !data) return { kind: "error", message: status.error?.message ?? "Could not reach the API." };
    if (returning) return { kind: "wait", message: "Returning to the overview…" };
    return data ? null : { kind: "wait", message: "Checking installation…" };
  });
</script>

<DraftGuard dirty={unsaved} preserveOnSamePath />
<DiscardQuestion />

{#if gate}
  <AuthShell title={`Set up ${PRODUCT_NAME}`}>
    {#if gate.kind === "error"}
      <div class="space-y-4">
        <Alert variant="destructive">
          <AlertTitle>API unreachable</AlertTitle>
          <AlertDescription>{gate.message}</AlertDescription>
        </Alert>
        <Button size="lg" class="w-full" onclick={() => status.refetch()}>Retry</Button>
      </div>
    {:else}
      <p class="text-body text-muted-foreground" role="status">{gate.message}</p>
    {/if}
  </AuthShell>
{:else if data}
  <WizardShell
    {steps}
    {current}
    {busy}
    {problem}
    {...meta}
    blockedReason={current === "infrastructure" ? infrastructureBlock : undefined}
    onNavigate={leave}
    onNext={next}
    onSkip={skip}
  >
    {#if current === "infrastructure"}
      <InfrastructureStep
        checks={data.checks} warnings={data.warnings}
        checking={rechecking} paused={status.isPaused}
        refreshError={probeRunner.error?.message ?? status.error?.message ?? null}
        onRecheck={recheck}
      />
    {:else if current === "owner"}
      <OwnerStep
        bind:this={ownerStep}
        ownerCreated={data.owner_created}
        onCreated={() => void status.refetch()}
        onSubmitRequested={next}
      />
    {:else if current === "engines"}
      <EnginesStep bind:engines />
    {:else if current === "auth"}
      <AuthStep bind:this={authStep} {engines} status={data} />
    {:else if current === "defaults"}
      <DefaultsStep bind:this={defaultsStep} {engines} />
    {:else if current === "policy"}
      <PolicyStep bind:this={policyStep} />
    {:else if current === "modules"}
      <ModulesStep bind:this={modulesStep} />
    {:else if current === "collaboration"}
      <CollaborationStep bind:this={collabStep} />
    {:else if current === "host"}
      <HostStep bind:this={hostStep} defaultEngines={engines} onSubmitRequested={next} />
    {/if}
  </WizardShell>
{/if}
