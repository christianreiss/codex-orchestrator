import { createQuery, createMutation, useQueryClient } from '@tanstack/svelte-query';
import { api, apiFetch } from './client';
import type { Engine } from '#lib/constants/engines.ts';
export interface ModelPolicy {
  engine: Engine;
  latest_only: boolean;
  latest_models: string[];
  replacements: Record<string, string>;
  /** Open model gates: `mythos` while an enabled Claude account is CVP-verified. Absent on an older server (nothing open). */
  entitlements?: string[];
}
/** `engine` may be a getter, so a caller whose engine changes keeps one query that follows it. */
export function modelPolicyQuery(engine: Engine | null | (() => Engine | null)) {
  const read = typeof engine === 'function' ? engine : () => engine;
  return createQuery<ModelPolicy>(() => {
    const current = read();
    return {
      queryKey: ['settings', 'model-policy', current],
      queryFn: () => api.get<ModelPolicy>(`/admin/model-policy/${current}`),
      enabled: current !== null,
    };
  });
}
export function modelPolicyMutation(engine: Engine) {
  const qc = useQueryClient();
  return createMutation<ModelPolicy, Error, boolean>(() => ({
    mutationFn: latest_only => apiFetch<ModelPolicy>(`/admin/model-policy/${engine}`, { method: 'PUT', body: { latest_only } }),
    onSuccess: data => {
      qc.setQueryData(['settings', 'model-policy', engine], data);
      void qc.invalidateQueries({ queryKey: ['settings'] });
    },
  }));
}
