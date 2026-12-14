/** The first cxx release that ships the shared communicator. */
export const COMMUNICATOR_MIN_VERSION = "0.9.71";

/** True only for a host that reports a cxx version older than the communicator's first release. */
export function communicatorUnsupported(reported: string | null | undefined): boolean {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(reported ?? "");
  if (!match) return false;
  const have = [Number(match[1]), Number(match[2]), Number(match[3])];
  const need = COMMUNICATOR_MIN_VERSION.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (have[i]! !== need[i]!) return have[i]! < need[i]!;
  }
  return false;
}
