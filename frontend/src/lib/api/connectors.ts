import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
import { expectConnections, expectConnectorConfig } from "./answer-shape";
import { api } from "./client";
export interface Scope {
  categories: Record<string, "ro" | "rw">;
  tools: string[];
  hosts: number[];
  projects: string[];
  global: boolean;
  sensitive: string[];
}
export interface Policy {
  enabled: boolean;
  providers: Record<"chatgpt" | "claude" | "grok" | "kimi", boolean>;
  ceiling: Scope;
}
export interface Config {
  policy: Policy;
  can_manage: boolean;
  issuer: string;
  mcp_url: string;
  ready: boolean;
  hosts: { id: number; name: string }[];
  projects: string[];
  catalog: { name: string; category: string; description: string }[];
}
export interface Connection {
  last_call_at: string | null;
  id: string;
  provider: string;
  userId: number;
  createdAt: string;
  scope: Scope;
  operations: string[];
}
export const connectorConfig = () =>
  createQuery(() => ({
    queryKey: ["connectors", "config"],
    queryFn: async () => expectConnectorConfig<Config>(await api.get("/admin/connectors/config")),
  }));
export const connectorConnections = () =>
  createQuery(() => ({
    queryKey: ["connectors", "connections"],
    queryFn: async () => expectConnections<{ connections: Connection[] }>(await api.get("/admin/connectors/connections")),
  }));
/** Stores the whole policy; done once every connector query has the server's answer. */
export const createPolicyMutation = () => {
  const client = useQueryClient();
  return createMutation(() => ({
    mutationFn: (policy: Policy) => api.put("/admin/connectors/config", policy),
    onSuccess: () => client.invalidateQueries({ queryKey: ["connectors"] }),
  }));
};
