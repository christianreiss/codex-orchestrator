/**
 * How far the install of the command on screen has got. A step counts only when it lies after that
 * command: a host that is installed again still carries the times of its earlier install.
 *
 * Pure and import-free at runtime.
 */
import type { HostDetail } from "#lib/api/types.ts";

type InstallTimes = Partial<Pick<HostDetail,
  "installer_used_at" | "installer_expires_at" | "last_cron_check" | "last_refresh" | "claude_last_refresh" | "grok_last_refresh" | "kimi_last_refresh">>;

export interface InstallState {
  /** When the host fetched the installer with this command. */
  usedAt: string | null;
  /** When the new host agent first reported in. */
  installedAt: string | null;
  /** Since when it has a sign-in. */
  syncedAt: string | null;
  /** When the command lapses unless it is used. */
  expiresAt: string | null;
}

const notBefore = (value: string | null | undefined, start: string | null): string | null =>
  value && start && Date.parse(value) >= Date.parse(start) ? value : null;

export function installState(host: InstallTimes | undefined, shownExpiresAt: string | null): InstallState {
  // Right after a new command the loaded host still describes the one before it.
  const outdated = !!host?.installer_expires_at && !!shownExpiresAt && Date.parse(host.installer_expires_at) < Date.parse(shownExpiresAt);
  const usedAt = outdated ? null : (host?.installer_used_at ?? null);
  const installedAt = notBefore(host?.last_cron_check, usedAt);
  // A sign-in is dated by its own renewal, not by when the host got it: a host that holds one had it when it reported in, at the latest.
  const signIn = host?.last_refresh || host?.claude_last_refresh || host?.grok_last_refresh || host?.kimi_last_refresh || null;
  return {
    usedAt, installedAt,
    syncedAt: signIn && installedAt ? (notBefore(signIn, installedAt) ?? installedAt) : null,
    expiresAt: outdated ? shownExpiresAt : (host?.installer_expires_at ?? shownExpiresAt),
  };
}

/** An install that fetches the CLIs takes a few minutes; before that nobody needs to ask whether it got stuck. */
const UNFINISHED_AFTER_MS = 3 * 60_000;

/** Why a new command is offered: this one lapsed unused, or its install has not ended for some minutes. */
export function newCommandReason(state: InstallState, now: number): "expired" | "unfinished" | null {
  if (state.syncedAt) return null;
  if (state.usedAt) return now - Date.parse(state.usedAt) >= UNFINISHED_AFTER_MS ? "unfinished" : null;
  return state.expiresAt && Date.parse(state.expiresAt) <= now ? "expired" : null;
}
