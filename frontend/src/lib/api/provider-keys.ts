/**
 * Provider API keys: the real OpenAI, Anthropic, xAI and Moonshot keys that
 * answer a gateway surface while its source is `upstream`. Not the gateway
 * client keys (`keys.ts`): those authenticate callers, these pay the provider.
 *
 * A key value is write-only. It is sent once on create or rotate and no
 * response carries it again; records show `key_hint` only. Reads need
 * `auth.read_metadata`, every write `keys.manage`. Create and rotate do not
 * verify on their own; the console chains `verify` after a save.
 */
import { createQuery } from "@tanstack/svelte-query";
import { api } from "./client";
import type {
  ApiFallback,
  ApiSource,
  ApiSurfaceId,
  ApiSurfaceRow,
  CreateProviderKeyPayload,
  ProviderId,
  ProviderKey,
  ProviderKeyCreditCorrection,
  ProviderKeyState,
  ProviderKeysValue,
  UpdateProviderKeyPayload,
} from "./types";

/** Stable query key; mirrors the WS invalidation entries in `lib/ws/events.ts`. */
export const providerKeysQueryKey = ["provider-keys"] as const;

export function providerKeysQuery() {
  return createQuery<ProviderKeysValue>(() => ({
    queryKey: providerKeysQueryKey,
    queryFn: () => providerKeysApi.list(),
  }));
}

export const providerKeysApi = {
  list: () => api.get<ProviderKeysValue>("/admin/provider-keys"),

  create: (payload: CreateProviderKeyPayload) => api.post<ProviderKey>("/admin/provider-keys", payload),

  update: (id: number, payload: UpdateProviderKeyPayload) =>
    api.patch<ProviderKey>(`/admin/provider-keys/${id}`, payload),

  setState: (id: number, state: ProviderKeyState) =>
    api.post<ProviderKey>(`/admin/provider-keys/${id}/state`, { state }),

  /** `GET {effective_base_url}/models` with the key; returns the record with its verdict. */
  verify: (id: number) => api.post<ProviderKey>(`/admin/provider-keys/${id}/verify`, {}),

  /** `ids` must list every key of `provider` exactly once (409 otherwise). */
  reorder: (provider: ProviderId, ids: number[]) =>
    api.post<{ keys: ProviderKey[] }>("/admin/provider-keys/order", { provider, ids }),

  /** Replace this cycle's spend estimate of a key with a monthly credit; audited on the server. */
  correctCredit: (id: number, correction: ProviderKeyCreditCorrection) =>
    api.post<ProviderKey>(`/admin/provider-keys/${id}/credit`, correction),

  /**
   * Make `keyId` the provider's preferred key (tried first while its credit
   * lasts), or clear the choice with `null`. 409 `provider_key_not_usable` for
   * a paused or rejected key.
   */
  setPreferred: (provider: ProviderId, keyId: number | null) =>
    api.post<{ provider: ProviderId; preferred_key_id: number | null }>(`/admin/provider-keys/preferred`, { provider, key_id: keyId }),

  remove: (id: number) => api.delete<{ id: number; message?: string }>(`/admin/provider-keys/${id}`),

  /**
   * The surface default source, fallback and provider key pin. Lives with the
   * provider keys because `upstream` spends them. Source and fallback are
   * always sent: an omitted fallback would be kept while the source stays
   * `upstream`. The pin is sent only when given (`undefined` keeps it the same
   * way; null is any key in failover order).
   */
  setSurfaceSource: (surface: ApiSurfaceId, source: ApiSource, fallback: ApiFallback, providerKeyId?: number | null) =>
    api.post<ApiSurfaceRow>(`/admin/api/surfaces/${surface}/source`, {
      source,
      fallback,
      ...(providerKeyId !== undefined ? { provider_key_id: providerKeyId } : {}),
    }),
};
