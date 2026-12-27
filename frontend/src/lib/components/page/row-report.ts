/**
 * What a settings row that saves at once says about its one setting, to spread into `SettingsRow`
 * (DESIGN.md INT-3): it could not be loaded, or how the last change went. A change that failed reads the
 * same everywhere and "Try again" sends it once more; the control shows the stored value meanwhile.
 */
type Load = { isError: boolean; error: Error | null; refetch: () => unknown };
type Save<V> = { isPending: boolean; isSuccess: boolean; error: Error | null; variables: V | undefined; mutate: (value: V) => void };

export type RowReport = { pending: boolean; saved: boolean; error: string | null; onRetry?: () => void; retryLabel?: string };

export const notSaved = (error: unknown): string => `Not saved: ${error instanceof Error ? error.message : "the server returned no reason"}`;

export const notLoaded = (error: unknown): string => `Could not load this setting: ${error instanceof Error ? error.message : "unknown error"}`;

/** `asking`: the question that leads to this save is still open and shows the failure itself (INT-7). */
export function rowReport<V>(save: Save<V>, load?: Load | null, asking = false): RowReport {
  const { isPending: pending, isSuccess: saved } = save;
  if (load?.isError) return { pending, saved, error: notLoaded(load.error), onRetry: () => void load.refetch(), retryLabel: "Retry loading" };
  if (!save.error || asking) return { pending, saved, error: null };
  return { pending, saved, error: notSaved(save.error), onRetry: () => save.mutate(save.variables as V) };
}
