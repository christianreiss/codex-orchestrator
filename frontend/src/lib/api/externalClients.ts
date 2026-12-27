import { createMutation, createQuery, useQueryClient, type CreateMutationOptions } from "@tanstack/svelte-query";
import { api } from "./client";

/** How far agents trust what a client writes (docs/external-clients.md): the server's word, how the console says it, and what it means. */
export type ExternalTrust = "untrusted" | "peer" | "trusted" | "operator";
export const EXTERNAL_TRUST: readonly { value: ExternalTrust; label: string; description: string }[] = [
  { value: "untrusted", label: "Untrusted", description: "Agents read it and do nothing it asks for." },
  { value: "peer", label: "Peer", description: "Like another agent: it cannot give orders." },
  { value: "trusted", label: "Trusted", description: "May ask for work the agent is allowed to do." },
  { value: "operator", label: "Operator", description: "Agents treat it like their own human user." },
];

export interface ExternalClient {
  id: string;
  name: string;
  description: string;
  trust: ExternalTrust;
  enabled: boolean;
  key_prefix: string;
  /** SHA-256 repository key of the project view; null = fleet only. The remote text is never stored. */
  project_repository_key: string | null;
  address: string | null;
  last_poll_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ExternalClientInput {
  name: string;
  description: string;
  trust: ExternalTrust;
  enabled: boolean;
  /** Git remote of the project whose agents the client may see; null removes the view, absent keeps it. */
  project_remote?: string | null;
}

/** A key is returned exactly once, when it is minted. */
export interface ExternalClientWithKey {
  client: ExternalClient;
  key: string;
}

type MutationOpts<T, V> = Omit<CreateMutationOptions<T, Error, V, unknown>, "mutationFn">;

export const externalClientKeys = { all: ["external-clients"] as const };

export function externalClientsQuery() {
  return createQuery<{ clients: ExternalClient[] }>(() => ({
    queryKey: externalClientKeys.all,
    queryFn: () => api.get<{ clients: ExternalClient[] }>("/admin/external-clients"),
  }));
}

function settle<T, V>(opts: MutationOpts<T, V>) {
  const client = useQueryClient();
  return {
    ...opts,
    onSettled: (...args: Parameters<NonNullable<MutationOpts<T, V>["onSettled"]>>) => {
      void client.invalidateQueries({ queryKey: externalClientKeys.all });
      opts.onSettled?.(...args);
    },
  };
}

export function externalClientCreateMutation(opts: MutationOpts<ExternalClientWithKey, ExternalClientInput> = {}) {
  return createMutation<ExternalClientWithKey, Error, ExternalClientInput>(() => ({
    mutationFn: (input) => api.post<ExternalClientWithKey>("/admin/external-clients", input),
    ...settle(opts),
  }));
}

export function externalClientUpdateMutation(opts: MutationOpts<{ client: ExternalClient }, { id: string; patch: Partial<ExternalClientInput> }> = {}) {
  return createMutation<{ client: ExternalClient }, Error, { id: string; patch: Partial<ExternalClientInput> }>(() => ({
    mutationFn: ({ id, patch }) => api.patch<{ client: ExternalClient }>(`/admin/external-clients/${id}`, patch),
    ...settle(opts),
  }));
}

export function externalClientRotateMutation(opts: MutationOpts<ExternalClientWithKey, string> = {}) {
  return createMutation<ExternalClientWithKey, Error, string>(() => ({
    mutationFn: (id) => api.post<ExternalClientWithKey>(`/admin/external-clients/${id}/rotate-key`, {}),
    ...settle(opts),
  }));
}

export function externalClientDeleteMutation(opts: MutationOpts<{ ok: boolean }, string> = {}) {
  return createMutation<{ ok: boolean }, Error, string>(() => ({
    mutationFn: (id) => api.delete<{ ok: boolean }>(`/admin/external-clients/${id}`),
    ...settle(opts),
  }));
}
