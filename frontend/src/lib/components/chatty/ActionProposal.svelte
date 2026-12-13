<script lang="ts">
  /**
   * A Chatty action button, expanded into the inline change card. The server
   * re-checks the signed proposal for this session (proposals/verify); on
   * confirm the console re-checks once more, refuses a plan that changed in
   * between, and then calls the same existing admin endpoint (through the same
   * client mutation) the ordinary page uses. Chatty's server never executes
   * these operations.
   */
  import { untrack } from "svelte";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { ApiError } from "#lib/api/client.ts";
  import { verifyChattyProposal, type ChattyPreview, type ChattyProposalCheck } from "#lib/api/chatty.ts";
  import { createAutoUpdateToggleMutation, createHostEnginesMutation } from "#lib/api/hosts.ts";
  import { createDisableInsecureMutation } from "#lib/api/insecure.ts";
  import { accountsApi, accountsKeys } from "#lib/api/accounts.ts";
  import { versionsCheckMutation } from "#lib/api/settings.ts";
  import { engineLabel } from "#lib/constants/engines.ts";
  import { ACTION_RISK, actionRequest, samePlan, type ActionRequest, type ChattyActionElement } from "./actions";
  import ChangeCard from "./ChangeCard.svelte";
  import type { ProposalCard, Verified } from "./proposals.svelte";

  type Props = {
    element: ChattyActionElement;
    /** Kept by the panel per proposal, so a minimize keeps the check, the receipt and the typed name. */
    card: ProposalCard;
    now: number;
    onClose: () => void;
    onNavigate: (event: MouseEvent, path: string) => void;
  };
  let { element, card, now, onClose, onNavigate }: Props = $props();
  // Unique per mounted card: two proposals may share a token suffix.
  const uid = $props.id();

  const qc = useQueryClient();
  const hostEngines = createHostEnginesMutation(qc);
  const autoUpdate = createAutoUpdateToggleMutation(qc);
  const disableInsecure = createDisableInsecureMutation(qc);
  const versionsCheck = versionsCheckMutation();

  const engines = (value: unknown) => Array.isArray(value) ? value.map((e) => engineLabel(String(e))).join(", ") : "";
  /** The verified plan in the card's before → after grammar. */
  function previewOf(v: Verified): ChattyPreview {
    const plan = (v.plan ?? {}) as Record<string, unknown>;
    // Only the engine plans carry both sides; other actions explain themselves in the server's summary lines.
    const changes = v.action.startsWith("host.engine.")
      ? [{ field: "engines", label: "Engines", before: engines(plan.engines_before), after: engines(plan.engines_after) }]
      : [];
    const target = v.target ? {
      ...v.target,
      label: v.target.kind === "host" ? "Host" : v.target.kind === "account" ? "Account" : "Target",
      href: v.target.kind === "host" ? `/hosts/${v.target.id}` : v.target.kind === "account" ? "/accounts" : undefined,
    } : null;
    return {
      title: v.title.replace(/\?$/, ""), target, changes, consequences: v.summary,
      risk: v.risk === "danger" ? "danger" : "confirm", confirm_label: v.confirm_label, confirm_text: v.risk === "danger" ? v.confirm_text : null,
    };
  }
  const fallback: ChattyPreview = $derived({ title: element.label, target: null, changes: [], consequences: [], risk: element.risk === "danger" ? "danger" : "confirm", confirm_label: "Confirm", confirm_text: null });
  const preview = $derived(card.checked ? previewOf(card.checked) : fallback);

  /** The server check must describe the clicked action and a request the console allows. */
  function accept(result: ChattyProposalCheck): { verified: Verified; request: ActionRequest } | string {
    if (!result.available) return result.detail || "This suggestion is no longer valid. Ask Chatty again.";
    const request = result.action === element.action && result.risk === ACTION_RISK[element.action] ? actionRequest(element.action, result.plan) : null;
    return request ? { verified: result, request } : "The console cannot carry out this suggestion.";
  }

  async function check() {
    card.cardState = "checking"; card.error = null;
    try {
      const outcome = accept(await verifyChattyProposal(element.proposal));
      if (typeof outcome === "string") { card.error = outcome; card.cardState = "closed"; }
      else { card.checked = outcome.verified; card.cardState = "pending"; }
    } catch (e) {
      // The check itself failed (network, server error): the suggestion may still be valid, so offer to check again.
      const refused = e instanceof ApiError && e.status >= 400 && e.status < 500;
      card.error = e instanceof Error && refused ? e.message : null;
      card.cardState = refused ? "closed" : "check_failed";
    }
  }
  // A card checks once when it first opens; reopening the panel shows the kept state (confirm re-checks anyway).
  $effect(() => { if (untrack(() => card.cardState === "checking" && !card.busy)) void check(); });

  async function execute(request: ActionRequest): Promise<string> {
    switch (request.kind) {
      case "host-engines":
        await hostEngines.mutateAsync({ id: request.hostId, engines: request.engines });
        return "";
      case "host-auto-update":
        await autoUpdate.mutateAsync({ id: request.hostId, value: request.enabled });
        return "";
      case "host-insecure-close":
        await disableInsecure.mutateAsync({ id: request.hostId });
        return "";
      case "account-verify": {
        const result = await accountsApi.verify(request.accountId);
        void qc.invalidateQueries({ queryKey: accountsKeys.all() });
        return `Check result: ${result.verification_state}${result.reason ? ` (${result.reason})` : ""}`;
      }
      case "versions-check":
        await versionsCheck.mutateAsync();
        return "";
    }
  }

  async function confirm() {
    const shown = card.checked;
    if (!shown || card.busy) return;
    card.busy = true; card.error = null;
    try {
      // Re-check right before the call: a target that changed since the card opened needs a new confirmation.
      const outcome = accept(await verifyChattyProposal(element.proposal));
      if (typeof outcome === "string") { card.error = outcome; card.cardState = "closed"; return; }
      if (!samePlan(outcome.verified.plan, shown.plan) || outcome.verified.title !== shown.title) {
        card.checked = outcome.verified;
        card.error = "The state has changed. Review the updated change and confirm again.";
        return;
      }
      try {
        const detail = await execute(outcome.request);
        // The card's title already names the change; the receipt says only that it happened.
        card.summary = ["Done.", ...(detail ? [detail] : [])];
        card.receiptAt = new Date().toISOString();
        card.cardState = "applied";
      } catch (e) {
        // A refused request did not run; a transport failure or server error has an unknown outcome.
        const refused = e instanceof ApiError && e.status >= 400 && e.status < 500;
        card.summary = [refused ? (e as Error).message : "Check the current state before you try again."];
        card.cardState = refused ? "refused" : "unknown";
      }
    } catch (e) {
      card.error = e instanceof Error ? e.message : "The suggestion could not be checked.";
    } finally {
      card.busy = false;
    }
  }
</script>

<ChangeCard
  domId={`chatty-proposal-${uid}`}
  {preview}
  cardState={card.cardState}
  expiresAt={card.checked?.expires_at ?? element.expires_at}
  {now}
  busy={card.busy}
  error={card.error}
  summary={card.summary}
  receiptAt={card.receiptAt}
  footnote="Runs through the page's own action, with your permissions."
  withNote={false}
  bind:draftInputs={card.drafts}
  onConfirm={() => void confirm()}
  onReject={onClose}
  onRecheck={() => void check()}
  {onNavigate}
/>
