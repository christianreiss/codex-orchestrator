import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
import { api } from "./client";

/** The fleet's browser (`/admin/browser/*`, docs/browser.md). */
export type BrowserSource = "local" | "remote";

export interface BrowserState {
  enabled: boolean;
  source: BrowserSource;
  remote_url: string | null;
  remote_token_set: boolean;
  remote_ca_set: boolean;
  reachable: boolean;
  /** Why it does not answer; see `browserReason`. */
  reason: string | null;
  running: number;
}

export interface BrowserTab {
  tab_id: number;
  title: string;
  url: string;
}

export interface BrowserTask {
  id: string;
  name: string;
  host_id: number;
  host: string | null;
  agent: string | null;
  status: "open" | "closed";
  running: boolean;
  run_count: number;
  last_run_status: "ok" | "error" | "unknown" | null;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  tabs: BrowserTab[];
}

export interface BrowserTasks {
  tasks: BrowserTask[];
  other_tabs: BrowserTab[];
}

export interface BrowserTakeover {
  id: string;
  tab_id: number;
  state: string;
  release_reason: string | null;
  expires_at: string;
}

export interface BrowserChange {
  enabled?: boolean;
  source?: BrowserSource;
  remote_url?: string | null;
  remote_token?: string | null;
  remote_ca?: string | null;
}

export const browserKeys = {
  all: ["browser"] as const,
  state: ["browser", "state"] as const,
  tasks: ["browser", "tasks"] as const,
};

export const readBrowserState = () => api.get<BrowserState>("/admin/browser/state");
export const startTakeover = (tab_id: number) => api.post<BrowserTakeover>("/admin/browser/takeovers", { tab_id });
export const releaseTakeover = (id: string) => api.post<BrowserTakeover>(`/admin/browser/takeovers/${encodeURIComponent(id)}/release`, {});

export function browserStateQuery() {
  return createQuery<BrowserState>(() => ({ queryKey: browserKeys.state, queryFn: readBrowserState }));
}

/** Names open pages, so it needs `browser.control`. */
export function browserTasksQuery(enabled: () => boolean) {
  return createQuery<BrowserTasks>(() => ({ queryKey: browserKeys.tasks, queryFn: () => api.get<BrowserTasks>("/admin/browser/tasks"), enabled: enabled() }));
}

export function browserChangeMutation(onSuccess?: () => void) {
  const client = useQueryClient();
  return createMutation<BrowserState, Error, BrowserChange>(() => ({
    mutationFn: (change) => api.put<BrowserState>("/admin/browser/state", change),
    onSuccess: (state) => {
      client.setQueryData(browserKeys.state, state);
      onSuccess?.();
    },
    onSettled: () => void client.invalidateQueries({ queryKey: browserKeys.all }),
  }));
}

export function closeBrowserTaskMutation(onSuccess?: () => void) {
  const client = useQueryClient();
  return createMutation<unknown, Error, string>(() => ({
    mutationFn: (id) => api.post(`/admin/browser/tasks/${encodeURIComponent(id)}/close`, {}),
    onSuccess: () => onSuccess?.(),
    onSettled: () => void client.invalidateQueries({ queryKey: browserKeys.tasks }),
  }));
}
