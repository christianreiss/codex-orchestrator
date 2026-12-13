
export function agentNameKey(value: string): string {
  return value
    .trim()
    .normalize('NFC')
    .toLowerCase()
    .replaceAll('ä', 'ae')
    .replaceAll('ö', 'oe')
    .replaceAll('ü', 'ue')
    .replaceAll('ß', 'ss');
}

export const AGENT_NAME_COOLDOWN_SECONDS = 86_400;

export function namedSessionTitle(name: string | null | undefined, title: string | null): string | null {
  if (!name) return title;
  const prefix = `(${name})`;
  const task = (title ?? '').trim();
  return task === prefix || task.startsWith(`${prefix} `) ? task : `${prefix}${task ? ` ${task}` : ''}`;
}
