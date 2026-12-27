/** What the Shared files page says about a file, the pool and its limits. Pure, so `node --test` can load it. */
import type { TransferRow, TransferState } from "#lib/api/transfers.ts";

const KIB = 1024;
const MIB = 1024 * KIB;
const GIB = 1024 * MIB;

function inSize(bytes: number): { amount: string; unit: string } {
  const [size, unit] = bytes >= GIB ? [GIB, "GiB"] : bytes >= MIB ? [MIB, "MiB"] : bytes >= KIB ? [KIB, "KiB"] : [1, "B"];
  const value = bytes / size;
  return { amount: value < 10 && value % 1 ? value.toFixed(1).replace(/\.0$/, "") : String(Math.round(value)), unit };
}
/** "412 MiB", "1.2 GiB". */
export function sizeWords(bytes: number): string {
  const { amount, unit } = inSize(Math.max(0, bytes));
  return `${amount} ${unit}`;
}
/** "96 of 240 MiB": two sizes that share a unit name it once. */
export function sizeOf(part: number, whole: number): string {
  const [a, b] = [inSize(Math.max(0, part)), inSize(Math.max(0, whole))];
  return a.unit === b.unit ? `${a.amount} of ${b.amount} ${b.unit}` : `${a.amount} ${a.unit} of ${b.amount} ${b.unit}`;
}

/** How long the fleet keeps a file, in whole minutes. */
export function keptSeconds(row: Pick<TransferRow, "created_at" | "expires_at">): number | null {
  const seconds = (Date.parse(row.expires_at) - Date.parse(row.created_at)) / 1000;
  return Number.isFinite(seconds) && seconds > 0 ? Math.max(1, Math.round(seconds / 60)) * 60 : null;
}

/** Why a file cannot be downloaded or deleted right now; undefined when it can. */
export function downloadBlock(status: string): string | undefined {
  if (status === "live") return undefined;
  return status === "uploading" ? "Still uploading; download when it is complete" : `This file is ${status}; its bytes are gone`;
}
export function deleteBlock(status: string): string | undefined {
  if (status === "live") return undefined;
  return status === "uploading" ? "Deleting waits until the upload completes or expires" : `This file is already ${status}`;
}

export interface PoolUse {
  /** 0 to 100; null for a pool without a limit. */
  percent: number | null;
  words: string;
  /** Uploads are refused once the pool is full, so it speaks up from 80 %. */
  alarm: string | null;
}
export function poolUse(state: Pick<TransferState, "used_bytes" | "quota_bytes">): PoolUse {
  if (state.quota_bytes <= 0) return { percent: null, words: `${sizeWords(state.used_bytes)} used`, alarm: null };
  const percent = Math.min(100, Math.round((state.used_bytes / state.quota_bytes) * 100));
  return { percent, words: `${sizeOf(state.used_bytes, state.quota_bytes)} used`, alarm: percent >= 100 ? "The pool is full, uploads are refused" : percent >= 80 ? "The pool is almost full" : null };
}

export interface Unit { value: string; size: number }
export const TIME_UNITS: readonly Unit[] = [{ value: "minutes", size: 60 }, { value: "hours", size: 3600 }, { value: "days", size: 86_400 }];
export const SIZE_UNITS: readonly Unit[] = [{ value: "MiB", size: MIB }, { value: "GiB", size: GIB }];
/** A stored limit as a number and the largest unit it fills evenly: 86400 → 1 day, 0 → 0 in the smallest. */
export function inUnit(stored: number, units: readonly Unit[]): { amount: number; unit: string } {
  const unit = [...units].reverse().find((candidate) => stored > 0 && stored % candidate.size === 0) ?? units[0]!;
  return { amount: stored / unit.size, unit: unit.value };
}
/** Back to seconds or bytes; NaN for an empty or broken field. */
export function fromUnit(amount: unknown, unit: string, units: readonly Unit[]): number {
  if (amount === null || amount === "" || amount === undefined) return Number.NaN;
  return Math.round(Number(amount) * (units.find((candidate) => candidate.value === unit)?.size ?? Number.NaN));
}
