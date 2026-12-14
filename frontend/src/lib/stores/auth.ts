/**
 * Auth store. Hydrates from `GET /admin/auth/status`. Exposes a readable
 * `authStore` and an `authActions` API.
 */
import { get, writable, type Readable } from "svelte/store";
import { browser } from "$app/env";
import { api, ApiError } from "../api/client";
import type { AuthStatus, User } from "../api/types";
import {
  capabilityChecker,
  type AuthorizationMode,
  type Capability,
} from "../auth/capabilities";

export interface AuthState {
  authenticated: boolean;
  enforced: boolean;
  user: User | null;
  roles: string[];
  /** Capability names the server reported for this session. */
  capabilities: string[];
  /**
   * Whether the signed-in operator holds a capability. Presentation only —
   * the server re-checks every request and answers 403 regardless of what
   * this says.
   */
  can: (capability: Capability) => boolean;
  /**
   * How the fleet enforces the capability matrix. `compatible` reproduces the
   * pre-matrix rules so an upgrade changes nothing; `strict` applies the
   * matrix. Surfaced so an owner can see the posture and act on it rather than
   * discovering it from a support ticket.
   */
  authorizationMode: AuthorizationMode;
  /**
   * How a forgotten password can be reset: by email, or, without a mail
   * server, only by another owner or `bin/install.sh reset-owner-password`.
   * `null` until the server said so.
   */
  passwordReset: "email" | "unavailable" | null;
  loading: boolean;
  unreachable: string | null;
}

const initial: AuthState = {
  authenticated: false,
  enforced: false,
  user: null,
  roles: [],
  capabilities: [],
  can: capabilityChecker([]),
  authorizationMode: "strict",
  passwordReset: null,
  loading: true,
  unreachable: null,
};

const store = writable<AuthState>(initial);

function extractRoles(user: User | null | undefined): string[] {
  if (!user) return [];
  if (Array.isArray(user.roles)) return user.roles;
  if (typeof user.role === "string") return [user.role];
  return [];
}

let generation = 0;

async function refresh(background = false): Promise<AuthState> {
  const request = ++generation;
  if (!background) store.update((s) => ({ ...s, loading: true }));
  try {
    const status = await api.get<AuthStatus>("/admin/auth/status");
    if (request !== generation) return get(store);
    const capabilities = Array.isArray(status.capabilities) ? status.capabilities : [];
    const next: AuthState = {
      authenticated: Boolean(status.authenticated),
      enforced: Boolean(status.enforced),
      user: status.user ?? null,
      roles: status.roles ?? extractRoles(status.user),
      capabilities,
      can: capabilityChecker(capabilities),
      authorizationMode:
        status.authorization_mode === "compatible" ? "compatible" : "strict",
      passwordReset: status.password_reset ?? null,
      loading: false,
      unreachable: null,
    };
    store.set(next);
    return next;
  } catch (err) {
    if (request !== generation) return get(store);
    // If the endpoint is 401/403, treat as unauthenticated.
    if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
      const next: AuthState = {
        authenticated: false,
        enforced: true,
        user: null,
        roles: [],
        capabilities: [],
        can: capabilityChecker([]),
        authorizationMode: "strict",
        passwordReset: null,
        loading: false,
        unreachable: null,
      };
      store.set(next);
      return next;
    }
    // A transient recheck failure keeps the active editor and its unsaved input.
    if (background && get(store).authenticated) return get(store);
    store.update((s) => ({
      ...s,
      loading: false,
      unreachable: err instanceof Error ? err.message : "API unreachable",
    }));
    throw err;
  }
}

if (browser) void refresh().catch(() => { /* refresh recorded the failure. */ });

/** Events arriving during a status read still need one trailing read. */
let checking = false;
let changed = false;
async function recheck(): Promise<void> {
  if (checking) { changed = true; return; }
  checking = true;
  try {
    do {
      changed = false;
      await refresh(true).catch(() => { /* refresh recorded the failure. */ });
    } while (changed);
  } finally {
    checking = false;
  }
}

export const authStore: Readable<AuthState> = { subscribe: store.subscribe };

export const authActions = {
  /**
   * Submit login credentials to the admin auth endpoint. The backend
   * sets the session cookie; we just refresh local state on success.
   */
  async login(payload: { username: string; password?: string; method?: string }): Promise<AuthState> {
    await api.post("/admin/auth/login", payload);
    return refresh();
  },

  async logout(): Promise<AuthState> {
    try {
      await api.post("/admin/auth/logout");
    } catch (error) {
      // A lost acknowledgement can follow a committed server-side logout.
      const session = await refresh(true);
      if (session.authenticated) throw error;
      return session;
    }
    // The server confirmed its commit and cleared the cookie. Drop private
    // data immediately, even when the next status read cannot reach the API.
    generation++;
    const session = { ...initial, enforced: get(store).enforced, loading: false };
    store.set(session);
    return session;
  },

  refresh,
  recheck,
};
