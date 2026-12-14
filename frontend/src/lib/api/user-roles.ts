/** `GET /admin/users/roles`: the server's role table, with the words the People page shows. */
import { createQuery, type CreateQueryResult } from "@tanstack/svelte-query";
import { api } from "./client";

export interface RoleDocs {
  /** Display order: the most privileged role first. */
  roles: Array<{ id: string; label: string; description: string; capabilities: string[] }>;
  capabilities: Array<{ id: string; area: string; label: string }>;
  authorization_mode: "compatible" | "strict";
}

export const ROLE_DOCS_QUERY_KEY = ["user-roles"] as const;

export function createRoleDocsQuery(): CreateQueryResult<RoleDocs, Error> {
  return createQuery<RoleDocs, Error>(() => ({
    queryKey: ROLE_DOCS_QUERY_KEY,
    queryFn: () => api.get<RoleDocs>("/admin/users/roles"),
    staleTime: 5 * 60_000,
  }));
}
