/** Whether a host's reported CLI version meets a model's documented minimum. No minimum: always. */
export function supportsCli(observed: string | null | undefined, minimum: string | null | undefined): boolean {
  if (!minimum) return true;
  const match = observed?.match(/\b(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?/);
  if (!match) return false;
  const required = minimum.split(".").map(Number);
  for (let part = 0; part < 3; part++) {
    const difference = Number(match[part + 1]) - required[part];
    if (difference !== 0) return difference > 0;
  }
  // A prerelease of the minimum comes before it.
  return !match[4];
}

export type FlooredOption = { label: string; value: string; minimum: string | undefined; disabled: boolean };

/** Picker options with the models this CLI version cannot run disabled. */
export function withCliFloor(
  options: ReadonlyArray<{ label: string; value: string }>,
  observed: string | null | undefined,
  minimumOf: (model: string) => string | undefined,
): FlooredOption[] {
  return options.map((option) => {
    const minimum = minimumOf(option.value);
    return { ...option, minimum, disabled: !supportsCli(observed, minimum) };
  });
}

/** Names the blocked models with their minimum; null when none is blocked. */
export function blockedModelsNote(options: readonly FlooredOption[], cli: string): string | null {
  const blocked = options.filter((option) => option.disabled);
  if (blocked.length === 0) return null;
  return `Needs a newer ${cli} than this host reports: ${blocked.map((option) => `${option.label} (${option.minimum})`).join(", ")}.`;
}
