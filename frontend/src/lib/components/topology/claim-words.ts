/** A resource claim in words: what kind of thing is held, and which one. */
const KIND: Record<string, string> = { path: "Folder", git: "Repository", service: "Service", remote: "Remote service" };
const STATE: Record<string, string> = { active: "Held", waiting: "Waiting", uncertain: "Unclear", released: "Released" };

export function claimWord(state: string): string {
  return STATE[state] ?? state.charAt(0).toUpperCase() + state.slice(1).replaceAll("_", " ");
}

export function claimedThings(resources: unknown): { kind: string; target: string }[] {
  if (!Array.isArray(resources)) return [];
  return resources.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const { kind, path, common_dir: repository, branch, service, fqdn } = entry as Record<string, unknown>;
    const text = (value: unknown) => (typeof value === "string" ? value : "");
    const target =
      kind === "git" ? [text(repository), text(branch)].filter(Boolean).join(", ")
      : kind === "remote" ? [text(service), text(fqdn)].filter(Boolean).join(" on ")
      : text(path) || text(service);
    return target ? [{ kind: KIND[text(kind)] ?? text(kind), target }] : [];
  });
}
