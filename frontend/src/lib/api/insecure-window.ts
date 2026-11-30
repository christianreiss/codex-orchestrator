/** Returns true if the host's insecure window is currently open. Pure (no imports) for `node --test`. */
export function isInsecureWindowActive(host: {
  secure?: boolean;
  insecure_enabled_until?: string | null;
}, now = Date.now()): boolean {
  if (host.secure) return false;
  const until = host.insecure_enabled_until;
  if (!until) return false;
  const ts = Date.parse(until);
  if (Number.isNaN(ts)) return false;
  return ts > now;
}
