/**
 * The access desk: the hosts asking for access, what was just decided about them, and the decisions
 * themselves. The box that opens by itself and the Host access sheet show the same desk.
 *
 * A decided request leaves the server's list at once. Its row stays for a moment with the outcome
 * (`insecure-resolutions`), whoever decided it: this browser, another operator, a domain, the fleet
 * window or the server's own deadline.
 *
 * Create it while a component initialises; it uses the query context.
 */
import { useQueryClient } from "@tanstack/svelte-query";
import { untrack } from "svelte";
import { fromStore, type Readable } from "svelte/store";
import { toast } from "svelte-sonner";
import { ApiError } from "#lib/api/client.ts";
import { createAllowDomainMutation, createApproveInsecureMutation, createDenyInsecureMutation, insecureApprovalsQuery, insecureKeys } from "#lib/api/insecure.ts";
import type { InsecureApprovalRequest } from "#lib/api/types.ts";
import { clearResolved, deniedOutcome, markResolved, markResolvedMany, resolutions, type ResolutionOutcome } from "#lib/stores/insecure-resolutions.ts";
import type { WsEvent } from "#lib/ws/client.ts";
import { ACCESS_ALLOW_MINUTES, remainingFraction, requestSpanMs } from "./access-decision.ts";

/** Server-side lifetime of a pending request; only the fallback when `expires_at` is absent. */
const REQUEST_TTL_MS = 5 * 60_000;

export type AccessRow = InsecureApprovalRequest & {
  /** How it was decided, while the row still shows it. */
  ghost: ResolutionOutcome | null;
  expiresMs: number | null;
  /** How long this request waits in all, from its own timestamps (P2-1). */
  spanMs: number;
};

function expiresMs(r: InsecureApprovalRequest): number | null {
  const explicit = r.expires_at ? Date.parse(r.expires_at) : NaN;
  if (Number.isFinite(explicit)) return explicit;
  const requested = r.requested_at ? Date.parse(r.requested_at) : NaN;
  return Number.isFinite(requested) ? requested + REQUEST_TTL_MS : null;
}

/**
 * The domain "Allow domain" would write, as the server's `resolveParentDomain`: one label stripped, and
 * nothing that would leave a bare registrable-looking name.
 */
export function parentDomain(fqdn: string | null | undefined): string | null {
  if (typeof fqdn !== "string") return null;
  const parts = fqdn.toLowerCase().trim().split(".").filter(Boolean);
  return parts.length < 3 ? null : parts.slice(1).join(".");
}

export class AccessDesk {
  readonly approvals = insecureApprovalsQuery();
  readonly #qc = useQueryClient();
  readonly #approve = createApproveInsecureMutation(this.#qc);
  readonly #deny = createDenyInsecureMutation(this.#qc);
  readonly #allowDomain = createAllowDomainMutation(this.#qc);
  readonly #ghosts = fromStore(resolutions);

  /** One clock for every countdown; it runs while `active` says the desk is on screen. */
  now = $state(Date.now());
  /** "Allow all" is running: the single decisions wait. */
  allowingAll = $state(false);
  // Rows the server gave us, kept so a row can still show its outcome after it left the pending list.
  #known = $state(new Map<number, InsecureApprovalRequest>());

  readonly rows = $derived.by<AccessRow[]>(() => {
    const live = this.approvals.data?.requests ?? [];
    const ghosts = this.#ghosts.current;
    const row = (r: InsecureApprovalRequest, ghost: ResolutionOutcome | null): AccessRow => {
      const end = expiresMs(r);
      // Past its deadline is past its deadline, whether or not the refetch that says so has landed.
      return { ...r, ghost: !ghost && end !== null && this.now >= end ? "timeout" : ghost, expiresMs: end, spanMs: requestSpanMs(r, REQUEST_TTL_MS) };
    };
    const out = live.map((r) => row(r, ghosts.get(r.id)?.outcome ?? null));
    const seen = new Set(live.map((r) => r.id));
    for (const [id, resolution] of ghosts) {
      const known = seen.has(id) ? undefined : this.#known.get(id);
      if (known) out.push(row(known, resolution.outcome));
    }
    // Someone waiting in a terminal first, then oldest first.
    return out.sort((a, b) => Number(!!b.live) - Number(!!a.live) || a.id - b.id);
  });
  /** Still open for a decision. */
  readonly open = $derived(this.rows.filter((r) => !r.ghost));

  constructor(active: () => boolean, events: () => Readable<WsEvent | null> | undefined) {
    $effect(() => {
      if (!active()) return;
      this.now = Date.now();
      const timer = setInterval(() => (this.now = Date.now()), 1000);
      return () => clearInterval(timer);
    });
    // `untrack` on the read: this effect writes the state it reads.
    $effect(() => {
      const fetched = this.approvals.data?.requests;
      if (!fetched?.length) return;
      const next = new Map(untrack(() => this.#known));
      for (const r of fetched) next.set(r.id, r);
      this.#known = next;
    });
    $effect(() => events()?.subscribe((event) => {
      if (!event) return;
      const payload = (event.payload ?? {}) as Record<string, unknown>;
      if (event.type === "insecure.approved") markResolved(payload.request_id, "approved");
      else if (event.type === "insecure.denied") markResolved(payload.request_id, deniedOutcome(payload.reason));
      else if (event.type === "insecure.approval.changed") markResolvedMany(payload.cleared_request_ids, "auto");
      else if (event.type === "insecure.domain.allowed") {
        if (Array.isArray(payload.cleared_request_ids)) markResolvedMany(payload.cleared_request_ids, "domain");
        else markResolved(payload.request_id, "domain");
      }
    }));
  }

  /**
   * Marks the row first, then sends, so a click shows at once. A failure takes the mark back: the request
   * is still pending. A 409 is the exception: it was settled before, so the row says so and goes.
   */
  async #resolve(id: number, outcome: ResolutionOutcome, done: string, send: Promise<unknown>): Promise<void> {
    markResolved(id, outcome);
    try {
      await send;
      toast.success(done);
    } catch (err) {
      clearResolved(id);
      if (err instanceof ApiError && err.status === 409) {
        markResolved(id, "gone");
        void this.#qc.invalidateQueries({ queryKey: insecureKeys.approvals() });
        return;
      }
      toast.error(err instanceof Error ? err.message : "The server returned no reason");
    }
  }
  allow(id: number): Promise<void> {
    return this.#resolve(id, "approved", "Allowed", this.#approve.mutateAsync({ id, duration_minutes: ACCESS_ALLOW_MINUTES }));
  }
  deny(id: number): Promise<void> {
    return this.#resolve(id, "denied", "Denied", this.#deny.mutateAsync({ id }));
  }
  allowDomain(id: number, options: { duration_minutes: number; permanent: boolean }): Promise<void> {
    return this.#resolve(id, "domain", "Domain allowed", this.#allowDomain.mutateAsync({ id, ...options }));
  }
  /** Allows exactly the named requests, one after the other; what was settled meanwhile is skipped. */
  async allowAll(ids: readonly number[]): Promise<void> {
    if (this.allowingAll) return;
    this.allowingAll = true;
    try {
      const still = new Set(this.open.map((r) => r.id));
      for (const id of ids) if (still.has(id)) await this.allow(id);
    } finally {
      this.allowingAll = false;
    }
  }

  /** How many waiting requests a domain would answer. */
  covered(domain: string | null): number {
    if (!domain) return 0;
    return this.open.filter((r) => { const name = (r.fqdn ?? "").toLowerCase(); return name === domain || name.endsWith(`.${domain}`); }).length;
  }
  left(row: AccessRow): number | null { return row.expiresMs === null ? null : row.expiresMs - this.now; }
  fraction(row: AccessRow): number { return remainingFraction(row.expiresMs, row.spanMs, this.now); }
  asked(row: AccessRow): string {
    const at = row.requested_at ? Date.parse(row.requested_at) : NaN;
    if (!Number.isFinite(at)) return "";
    const seconds = Math.max(0, Math.round((this.now - at) / 1000));
    return seconds < 10 ? "asked just now" : seconds < 60 ? `asked ${seconds} s ago` : `asked ${Math.floor(seconds / 60)} min ago`;
  }
}
