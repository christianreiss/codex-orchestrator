/** A person and their role in words. What a role may do comes from the server (`GET /admin/users/roles`). */
import type { AdminUser, UserRole } from "#lib/api/types.ts";
import { ROLE_OPTIONS } from "./userSchema";

export const OWNER_ONLY = "Only an owner can change an owner";

const LABELS = Object.fromEntries(ROLE_OPTIONS.map((role) => [role.value, role.label])) as Record<string, string>;
const id = (role: string | null | undefined) => (role ?? "").toLowerCase();

export const roleLabel = (role: string | null | undefined): string => LABELS[id(role)] ?? role ?? "Unknown";
export const isOwner = (role: string | null | undefined): boolean => id(role) === "owner";
/** The most privileged role first, unknown ones last. */
export const roleRank = (role: string | null | undefined): number => { const rank = ROLE_OPTIONS.findIndex((option) => option.value === id(role)); return rank < 0 ? ROLE_OPTIONS.length : rank; };
export const personName = (person: AdminUser): string => person.name?.trim() || person.username;
/** A role in one short line, for choosing one. The roles sheet has the server's full text and every permission. */
export const ROLE_LINE: Record<UserRole, string> = {
  owner: "Everything, including other owners",
  admin: "Everything except changing owners",
  fleet_operator: "Runs hosts, settings and provider sign-ins",
  trusted_user: "Reads, opens host access, starts workflows",
  viewer: "Reads the console",
  user: "Reads the console; the older name of Viewer",
};
